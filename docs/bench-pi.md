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

The native workload has no editable draft, so the runner skips its edit scenario. All workloads require Bash as the sole declared tool. The runner verifies the number and sequence of requests, verifies tool call/result IDs and image counts where applicable, and checks that edited-out markers stay absent. Historical message prefixes must be stable during unedited turns. It compares message digests across variants after stripping only system messages and generated turn telemetry. It also compares the full extension request with synthetic paths and elapsed seconds normalized. Failures produce a nonzero exit code and a row in `samples.jsonl`. With `--bodies`, the first repetition and all failed checks include compressed provider requests. All inputs are synthetic.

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

## Measured results on Pi 1.12.0

The alternating comparison used Node 26.13.1 on a Debian 13 ext4 host with six available AMD EPYC-Rome CPUs. The baseline `9bbd62f` and deployed revision `8481c46` have identical `packages/` contents. The candidate was `6ac06f0`. Each row represents five fresh processes per applicable variant and eleven measured warm turns per process. All 115 processes and all 2,460 expected provider requests passed the request checks.

| Workload | Warm median native, baseline, candidate (ms) | Baseline p95 / p99 (ms) | Candidate p95 / p99 (ms) | Warm median CPU baseline, candidate (ms) |
| --- | --- | --- | --- | --- |
| short | 4.59 / 5.41 / 5.17 | 24.22 / 26.81 | 18.45 / 25.35 | 13.69 / 12.32 |
| long | 16.09 / 17.78 / 15.66 | 45.60 / 48.19 | 41.38 / 52.60 | 30.19 / 26.61 |
| large | 15.15 / 25.21 / 22.98 | 42.57 / 55.11 | 41.03 / 63.30 | 29.04 / 24.40 |
| tools | 41.37 / 48.97 / 50.08 | 58.22 / 70.37 | 67.73 / 76.07 | 50.28 / 52.13 |
| tool-output | 56.55 / 72.62 / 77.07 | 110.65 / 161.95 | 126.14 / 183.35 | 64.30 / 67.72 |
| image | 50.33 / 51.32 / 45.70 | 69.98 / 72.89 | 90.63 / 96.89 | 71.27 / 62.75 |
| edits | — / 5.71 / 5.54 | 21.10 / 23.07 | 20.44 / 22.17 | 11.62 / 12.37 |
| trace | 5.26 / 5.90 / 5.91 | 16.14 / 26.74 | 20.47 / 23.41 | 13.28 / 14.29 |

Median cold time to first request on the short workload was 1,005 ms native, 1,098 ms baseline and 1,074 ms candidate. Median idle reload was 1.28, 1.89 and 2.04 ms respectively. On the large workload, median peak RSS was 220, 286 and 292 MiB, and median warm logical I/O was about 1.0 KiB / 1.06 MB read/write native versus 1.13 MB / 2.20 MB for both extension versions. The ordinary draft still receives a complete atomic publication before every model request. Its I/O grows with draft size. The reduction in hashing and decoding work improves CPU time in the large workload. Bash-heavy medians and several p99s increased in this sample. The data supports a narrower improvement in several common histories and leaves Bash throughput and tail latency as open performance questions.

Both extension versions sent the same request after normalizing the synthetic path and elapsed seconds. On the short workload they sent 5,244 bytes on the final request versus 3,928 bytes from native Pi. This difference includes the Freehand prompt and turn telemetry. The mock provider supplies fixed token usage, so the comparison establishes the wire cost in bytes and prefix stability.

The exact invocation, per-process metrics, compressed requests and environment fingerprints are under `../harness-research/.audit/freehand26/bench/6ac06f0-measured/`. The recorded p0 and p100 bound the observed variation.

### Separate CPU profiles and memory series

The independent ext4 profile run measured twelve turns in each of the long and large workloads. Freehand accounted for 105.84 ms of sampled stack time for the large baseline and 75.12 ms for the large candidate. The long workload was 73.95 ms and 51.27 ms respectively. The large profile no longer shows UTF-8 decoding in the unchanged draft read path. The candidate probes only known telemetry timestamps before hashing message content. Publication remains the largest sampled caller. These are sampled stack times from one process per variant. Wall-clock comparisons use the unprofiled run above. Profiles are under `../harness-research/.audit/freehand26/bench/6ac06f0-profile/`.

The separate 220-turn short-workload run used one persistent Pi process per variant. Each provider request matched after normalizing extension metadata. Median warm latency at turns 11–40 was 3.22 / 4.29 / 4.39 ms for native / baseline / candidate. It was 5.16 / 12.03 / 8.61 ms at turns 191–220. Peak RSS was 201.84 / 269.31 / 265.87 MiB. Median observed heap usage in the final 30 turns was 75.37 / 93.79 / 92.89 MiB. GC observer totals were 59.08 / 76.54 / 65.62 ms. The working history grew at every turn. These samples cannot establish memory retention under a fixed-size steady workload. Per-turn measurements are under `../harness-research/.audit/freehand26/bench/6ac06f0-growth/`.
