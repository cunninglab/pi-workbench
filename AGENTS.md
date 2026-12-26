# Agent Instructions — `cunninglab/she-pi`

Read [STATUS.md](STATUS.md) first. Note that `she-pi-hub.service` runs live from this checkout.

## Verification
```sh
npm test
```

## Non-Negotiable Invariants
1. **Strict `bash`-only model tool surface**: Do not re-expose `pstack` or extra orchestration tools to the model (closed by [Issue 001](issues/001-ablation-pstack-tools.md)).
2. **Loopback-only Hub**: Never bind the Hub to `0.0.0.0` or add built-in VPN/tunnel code; external transport stays outside the repo.
3. **Trace safety**: Keep `calltrace` redacting inline images by sha256 and never logging secrets/auth headers.
4. **Live service discipline**: Run `npm test` before touching `she-pi-hub.service`; do not restart or push without user authorization.
5. **Scope**: Keep `she-pi` in maintenance mode. New multi-topic Personal Agent architecture belongs in `../she`, and cross-project experiments belong in `../harness-research`.
6. **Progress tracking**: Overwrite [STATUS.md](STATUS.md) in place at milestone boundaries (≤ 50 lines).
