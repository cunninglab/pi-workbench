# Reproducing the Freehand benchmark

Use a separate checkout and point the runner at an installed Pi SDK and two Freehand entry points. The runner creates a private temporary directory for each child and uses only a local OpenAI Completions SSE server. Each child loads the same Pi release, uses Bash, and persists a real Pi session. Development benchmarks can run with traces off in the ordinary scenarios. The `trace` scenario explicitly turns recording on.

```bash
baseline="$(mktemp -d)"
git archive 9bbd62f | tar --extract --directory "$baseline"
pi_dist="$HOME/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js"

node scripts/bench-pi.mjs --sdk "$pi_dist" \
  --baseline "$baseline/packages/pi-freehand-ext/src/index.ts" \
  --candidate packages/pi-freehand-ext/src/index.ts \
  --out .audit/freehand26/bench/measured --runs 5 --turns 12 --bodies

node scripts/bench-pi.mjs --sdk "$pi_dist" \
  --baseline "$baseline/packages/pi-freehand-ext/src/index.ts" \
  --candidate packages/pi-freehand-ext/src/index.ts \
  --out .audit/freehand26/bench/profile --runs 1 --turns 12 --scenarios large,long --profiles

node scripts/bench-profile.mjs .audit/freehand26/bench/profile/*.cpuprofile
node scripts/bench-stat.mjs
```

The runner rotates execution order each repetition and reverses it after each full rotation. Profile separately since profiling perturbs timings. Use a fresh results directory for each run. Pass an existing directory to `--scratch` to compare filesystems. The default is the OS temporary directory, which can be a RAM-backed filesystem. Use `--scenarios` to select a subset or `--variants` to select from native, baseline, and candidate. A larger `--turns` captures a memory series for a single process.

| Workload | Input |
| --- | --- |
| short | Fresh session with one text request per turn |
| long | 512 seeded text user and assistant pairs |
| large | 128 seeded pairs with 8 KiB per user message |
| tools | Three real Bash invocations per turn, then a plain response |
| tool-output | Three Bash invocations producing 1,900 lines each per turn, then a plain response |
| image | One valid 1×1 PNG per turn |
| edits | Atomic draft edit before each warm turn replacing the preceding marker |
| trace | Short workload with recording enabled in the extension |

The native workload has no editable draft, so the runner skips its edit scenario. All workloads require Bash as the sole declared tool. The runner verifies the number and sequence of requests, verifies tool call/result IDs and image counts where applicable, and checks that edited-out markers stay absent. Historical message prefixes must be stable during unedited turns. It compares message digests across variants after stripping only system messages and generated turn telemetry. It also compares the full extension request with synthetic paths and elapsed seconds normalized. Failures produce a nonzero exit code and a row in `samples.jsonl`. With `--bodies`, the first successful repetition of each workload also includes compressed provider requests. All inputs are synthetic.

## Reading the data

- `environment.json` records the exact SDK version, entry point digest, extension source digests, Node version, host, and arguments.
- `samples.jsonl` records each process and turn. Cold process to first request includes SDK initialization, session seeding, and loopback HTTP. In-process startup timing starts after session seeding. The reload measurement exercises Pi's SDK reload on the same warm session.
- Per-turn timings include Pi prompt handling, the extension, loopback transport and Bash when applicable. CPU counters cover the measured Node process. Child Bash CPU and the local provider's CPU are separate. Sampled event-loop delay includes the turn sequence and reload. GC durations are from Node's performance observer.
- Linux `/proc/self/io` combines disk, cached file I/O, and other reads and writes. Logical bytes and read/write syscall counts include measurement overhead. The disk bytes fields can show zero when the filesystem serves work through the page cache. Rename and stat calls are outside those counters.
- `summary.json` reports nearest-rank p0, p50, p95, p99, and p100. With five processes, cold p95 and p99 are the slowest sample. Individual turns in the same process share a history and are correlated.
- Raw request byte counts include message and system prompt overhead. The mock provider uses synthetic usage to exercise the usage path. This experiment cannot measure actual tokenizer cost, cache retention or billing. Prefix checks examine the provider request as sent.
- The SDK worker does not measure TUI rendering, OS cache drops, service scheduling, Bridge consumers, or remote model latency. The workload uses a small image to exercise conversion. It cannot characterize large-image resizing. The measured window cannot establish production memory growth.

## Baseline profiling and a rejected shortcut

The baseline profile on Pi 1.12.0 and Node 26.13.1 recorded about 87 ms attributed to Freehand frames across twelve warm/cold requests in the large workload. Hash update accounted for 34.5 ms, the publication frame for 17.7 ms, and the write buffer for 13.6 ms. Pi and the extension both serialize the large conversation. The extension also reads and hashes the draft, serializes and hashes its replacement, and uses an atomic rename with journal records. Pi's context runner makes a fresh structured clone before invoking extensions, so the identity of an old message object cannot serve as a cross-request cache key.

Reading the draft only when filesystem metadata changes can lose valid edits. On this host, a same-size rewrite preserved device, inode, mode, size, mtimeNs and ctimeNs in 9,964 of 10,000 trials. An ext4 run reproduced it in 9,550 of 10,000 trials. Both runs produced a collision on trial one. The test repeatedly opens and rewrites ordinary files. It forces no timestamp and needs no concurrent writer. Exercise the same proposed shortcut on another filesystem by passing its temporary directory to `bench-stat.mjs`. A local run with zero observed collisions cannot guarantee metadata uniqueness.
