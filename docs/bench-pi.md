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

## Intermediate results on Pi 1.12.0

The alternating comparison used Node 26.13.1 on a Debian 13 ext4 host with six available AMD EPYC-Rome CPUs. The baseline `9bbd62f` and deployed revision `8481c46` have identical `packages/` contents. This run used the intermediate revision `573c9ed`. Each row represents five fresh processes per applicable variant and eleven measured warm turns per process. All 115 processes and all 2,460 expected provider requests passed between 02:11:55 and 02:15:08 UTC on 2026-12-27. The trace scenario also verified that every request produced a record with an intact response and blob references.

| Workload | Warm median native, baseline, candidate (ms) | Baseline p95 / p99 (ms) | Candidate p95 / p99 (ms) | Warm median CPU baseline, candidate (ms) |
| --- | --- | --- | --- | --- |
| short | 4.51 / 5.21 / 5.81 | 21.21 / 24.67 | 18.46 / 32.68 | 12.38 / 12.53 |
| long | 14.04 / 17.87 / 16.64 | 43.65 / 47.34 | 38.73 / 44.08 | 29.16 / 31.06 |
| large | 15.09 / 23.96 / 22.70 | 42.77 / 52.06 | 38.68 / 40.11 | 25.04 / 24.42 |
| tools | 41.69 / 43.57 / 50.69 | 70.32 / 73.81 | 74.42 / 74.68 | 50.13 / 53.55 |
| tool-output | 59.42 / 75.02 / 78.55 | 121.18 / 125.37 | 119.41 / 130.83 | 72.58 / 73.32 |
| image | 46.77 / 45.27 / 45.58 | 77.94 / 83.83 | 92.46 / 119.62 | 69.30 / 60.63 |
| edits | — / 6.06 / 7.89 | 22.33 / 31.82 | 50.63 / 59.14 | 11.54 / 13.54 |
| trace | 6.01 / 10.38 / 10.19 | 37.37 / 111.43 | 23.96 / 50.35 | 12.06 / 10.73 |

Both the main measurement and the retest shared the host with other work, including Chromium. The one-minute load average reached 9.86 during the main edits and trace workloads and at least 12.56 during the trace retest. Keep both sets of rows as observations under shared load.

Median cold time to first request on the short workload was 974 ms native, 1,048 ms baseline and 1,056 ms candidate. Median idle reload was 1.25, 1.87 and 2.00 ms respectively. On the large workload, median peak RSS was 207, 286 and 292 MiB, and median warm logical I/O was about 1.0 KiB / 1.06 MB read/write native versus 1.13 MB / 2.20 MB for both extension versions. The ordinary draft still receives a complete atomic publication before every model request. Its I/O grows with draft size. In both intermediate comparisons, the long and large workload medians improved while continuous Bash and large tool output medians increased. The short and image workload changes had mixed directions across the two comparisons.

Both extension versions sent the same request after normalizing the synthetic path and elapsed seconds. On the short workload they sent 5,244 bytes on the final request versus 3,928 bytes from native Pi. This difference includes the Freehand prompt and turn telemetry. The mock provider supplies fixed token usage, so the comparison establishes the wire cost in bytes and prefix stability.

The invocation, per-process metrics, compressed requests and environment fingerprints are under `../harness-research/.audit/freehand26/bench/573c9ed-measured/`. The recorded p0 and p100 bound the observed variation. The earlier full comparison with candidate `6ac06f0` remains under `6ac06f0-measured/` in the same directory.

### Separate CPU profiles and memory series

The independent ext4 profile run measured twelve turns per workload across nine processes with zero failures between 02:15:08 and 02:15:25 UTC. Freehand accounted for 103.69 ms of sampled stack time for the large baseline and 84.26 ms for the large candidate. The long workload was 109.91 ms and 59.85 ms respectively. Large tool output was 144.74 ms and 119.03 ms despite the higher wall-clock median. The large profile no longer shows UTF-8 decoding in the unchanged draft read path. The candidate probes known telemetry timestamps before hashing message content. Publication remains the largest sampled candidate caller. These are sampled stack times from one process per variant. They give no causal explanation for the slower Bash-heavy wall-clock runs. The long profile started while competing host load was dropping. Profiles are under `../harness-research/.audit/freehand26/bench/573c9ed-profile/`.

The separate 220-turn short-workload run used one persistent Pi process per variant with zero failures between 02:15:25 and 02:15:34 UTC. Median latency at turns 11–40 was 3.35 / 4.69 / 4.48 ms for native / baseline / candidate. It was 6.19 / 8.64 / 9.47 ms at turns 191–220. Peak RSS was 205.46 / 272.98 / 269.38 MiB. Median observed heap usage in the final 30 turns was 75.69 / 93.15 / 92.56 MiB. GC observer totals were 72.33 / 80.51 / 62.18 ms. The working history grew at every turn. These samples cannot establish memory retention under a fixed-size steady workload. Per-turn measurements are under `../harness-research/.audit/freehand26/bench/573c9ed-growth/`.

### Retest of editing and tracing

The retest ran between 02:15:39 and 02:16:24 UTC with five fresh processes per variant and workload, 25 processes and 300 provider requests in total. All passed, including checks that the trace workload wrote paired request and response records with valid blob references.

| Workload | Warm median native, baseline, candidate (ms) | Baseline p95 / p99 (ms) | Candidate p95 / p99 (ms) | Warm median CPU baseline, candidate (ms) |
| --- | --- | --- | --- | --- |
| edits | — / 6.34 / 6.13 | 23.40 / 29.64 | 27.81 / 30.92 | 11.16 / 11.26 |
| trace | 10.29 / 15.28 / 15.25 | 41.85 / 65.03 | 35.91 / 79.58 | 12.57 / 11.90 |

The baseline and candidate edit processes all finished in 1.19–1.29 seconds. The trace processes finished in 1.24–3.48 seconds as one-minute host load climbed from 8.19 to at least 12.56. Trace medians in the retest were nearly equal. Trace tail latency remained noisy, and the retest could not establish performance on an idle host. Original results and per-process load readings are under `../harness-research/.audit/freehand26/bench/573c9ed-quiet-retest/`.

### Longer continuous Bash retest

A separate run compared `9bbd62f` and intermediate `573c9ed` with eight processes per revision and sixteen turns per process. All 16 processes and 1,024 provider requests passed between 02:17:37 and 02:18:23 UTC. The warm wall-clock median was 60.65 ms for the baseline and 60.68 ms for the candidate. Warm CPU medians were 39.84 and 40.76 ms. Wall-clock p95 was 122.04 and 128.87 ms, and p99 was 162.89 and 212.19 ms. The observed median increase from the five-run comparison did not recur in this retest. The high percentiles still varied. The one-minute host load average reached 10.88. The environment, samples and provider requests are under `../harness-research/.audit/freehand26/bench/tools-repeat/`.

## Full comparison at `b7b2ffa`

The later comparison repeated all eight workloads on Pi 1.12.0 against the same `9bbd62f` baseline. It used an isolated Git archive of `b7b2ffa` and the same runner settings as the previous full comparison. All 115 processes and 2,460 provider requests passed between 02:24:29 and 02:27:27 UTC on 2026-12-27. Every requested trace record and blob reference was present. Measured one-minute host load ranged from 1.89 to 3.23.

| Workload | Warm median native, baseline, candidate (ms) | Baseline p95 / p99 (ms) | Candidate p95 / p99 (ms) | Warm median CPU baseline, candidate (ms) |
| --- | --- | --- | --- | --- |
| short | 5.04 / 5.54 / 5.19 | 15.24 / 18.22 | 16.98 / 22.13 | 14.10 / 13.11 |
| long | 14.59 / 17.38 / 16.54 | 43.32 / 44.48 | 41.69 / 46.91 | 28.23 / 29.28 |
| large | 16.05 / 25.86 / 22.53 | 36.65 / 43.52 | 41.37 / 49.06 | 26.01 / 25.04 |
| tools | 43.26 / 48.12 / 48.34 | 72.50 / 83.61 | 65.72 / 70.99 | 50.54 / 49.49 |
| tool-output | 59.05 / 78.95 / 80.29 | 112.48 / 120.84 | 130.47 / 145.74 | 72.83 / 72.98 |
| image | 52.07 / 46.72 / 46.89 | 76.37 / 78.17 | 70.28 / 75.88 | 69.87 / 68.69 |
| edits | — / 5.57 / 5.51 | 19.24 / 22.25 | 21.11 / 26.04 | 12.67 / 11.99 |
| trace | 4.47 / 5.97 / 5.99 | 19.44 / 25.73 | 16.54 / 22.20 | 14.30 / 14.56 |

The 1 MiB history median improved by 3.33 ms while its p95 and p99 increased. Ordinary Bash and trace medians were nearly equal. Large tool output had a slightly higher median and larger tail increase. The 55 warm turns per variant in each workload share five process histories. The observed percentiles describe this sample.

Median cold time to first request on the short workload was 956 ms native, 1,060 ms baseline and 1,053 ms candidate. Median reload time was 1.25, 1.84 and 1.87 ms respectively. On the large workload, peak RSS medians were 218, 289 and 287 MiB. The two extension versions each performed approximately 1.13 MB of logical reads and 2.20 MB of logical writes per warm turn on that workload. Requests from both extension versions matched once the synthetic path and elapsed seconds were normalized.

The uninstrumented comparison applies to `b7b2ffa`. The CPU profiles and 220-turn memory series above remain measurements of `573c9ed`. Environment fingerprints, samples, extrema and compressed request bodies for this comparison are under `../harness-research/.audit/freehand26/bench/b7b2ffa-measured/`.
