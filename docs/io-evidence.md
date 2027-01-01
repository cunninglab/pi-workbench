# Bridge and calltrace evidence

## Observable behavior

Bridge sends an ordered NDJSON snapshot followed by events. It processes complete commands in input order. An async model selection can delay the next command. A prompt can keep running while the next abort command is processed. A peer that accumulates more than 1 MiB of pending writes is disconnected instead of receiving a stream with missing events. One large frame can start when the socket has room, so a large history snapshot remains supported. Reconnect to obtain a fresh snapshot. The existing Hub discovers the connection again on its normal scan. Unfinished stream deltas from the old connection are unavailable on reconnect.

Inbound command frames are capped at 32 MiB, matching the Hub HTTP body limit. While processing a command, the bridge pulls no further chunks from the socket. Close destroys connected sockets, and Node removes the listening socket. A successor listener can bind the same path as soon as Node removes the old socket.

Calltrace writes redacted blobs before the request record that refers to them. Each blob is content-addressed, and the request body remains unchanged. The trace keeps its private directory and file modes. It can be disabled and remains best effort. Logging omits request header containers and keeps the response header allowlist. Bedrock ConverseStream images are hashed from bytes and Gemini Interactions images retain their MIME type. Known image representations are covered by fixtures. Recognizable environment and meter strings in a later request are replaced by a `__redacted_telemetry` marker in the trace. This can also hide a string that quotes the format in documentation. Prompt and Bash text are otherwise recorded and can contain sensitive data. A custom adapter can introduce a new sensitive representation and needs its own redaction check.

A newline commits a trace record. Reopening discards a suffix lacking a newline, including a torn blob that ends with a nested closing brace. The log is for diagnostics, with no promise of power-loss durability. This recovery relies on one writer per session and cannot retroactively fix records or disclosures already written by older code.

## Regressions

| Reproduction | First incorrect behavior on the old implementation |
| --- | --- |
| Pause one Unix socket and emit 32 × 256 KiB tool deltas | Writes continue to queue and the peer remains connected |
| Send an unterminated 33 MiB command | The bridge holds the growing frame and waits indefinitely |
| Bind a successor immediately after closing a listener | The old close callback removes the new socket pathname |
| Send Bedrock bytes and tuples containing a synthetic API key to calltrace | The persisted records contain byte values and the key |
| Truncate the first blob just before the outer closing brace and newline, then reopen | The scanner treats the nested closing brace as complete and a new request refers to the torn record |
| Send Google `config.tools[].functionDeclarations` and Bedrock `toolConfig.tools[].toolSpec` | Tool summaries omit Bash |

The red runs are `red.log`, `red-close.log` and `red-tool-summary.log`. The final targeted run is `final-targeted.log`. Pi 1.12.0's Bedrock ConverseStream code constructs `image.source.bytes` from base64 before passing the request to `onPayload`. Its Gemini Interactions code uses `mime_type`. The existing real Pi trace test uses a loopback Chat Completions server and a real image attachment. The Bedrock and Gemini tests exercise the SDK request shapes directly, without using those providers' online APIs.

## Runtime d431f63

The last five alternating runs on the same fixtures used independent
processes and preceded the end-to-end benchmark. All 20 uninstrumented
processes passed. Times are p50 / p95 / p99 in milliseconds.

| Operation | Samples per revision | 9bbd62f | d431f63 |
| --- | ---: | --- | --- |
| First short trace | 120 | 0.418 / 1.329 / 2.585 | 0.203 / 0.451 / 2.923 |
| First long trace | 40 | 121.541 / 156.188 / 169.559 | 34.785 / 63.552 / 88.098 |
| Warm long trace | 160 | 20.761 / 31.561 / 36.451 | 18.400 / 27.243 / 32.808 |
| Reopen long trace | 40 | 6.377 / 9.032 / 9.590 | 6.151 / 8.540 / 8.857 |
| Bridge without receivers | 320 | 0.014 / 0.030 / 0.081 | 0.013 / 0.037 / 0.098 |
| Bridge with active reader | 320 | 0.195 / 0.447 / 0.628 | 0.202 / 0.443 / 0.521 |

The 40 first long traces ranged from 115.76 to 169.56 ms on the baseline
and 32.81 to 88.10 ms on the candidate. Median CPU time fell from 130.21
to 41.32 ms. Instrumentation separately confirmed two opens, twelve path
stats and all 4,099 writes in the candidate. The active reader received
every event. The new Bridge disconnected five of five stalled readers.
The old Bridge disconnected none. Peak RSS across all three Bridge scenarios
was 153.61–157.38 MiB on the baseline and 86.68–90.50 MiB on the candidate.
This measures a bounded disconnect and resync policy. Timing calls made
after a disconnect would not represent delivery to a slow consumer.

Raw evidence is in `../harness-research/.audit/freehand26/io/d431f63-*.json`.
The same audit root has `d431f63/io.txt` and `d431f63/retest-io.sh`.
The following sections preserve the earlier prototype and repeat results.

## Trace performance

Five alternating runs per checkout, Node 26.13.1, using separate processes and temporary directories on the same host during normal shared-worktree activity. The long fixture has 4,096 distinct simulated message and tool-result rows of roughly 512 bytes and one 1 MiB image. Warm requests retain the prefix and append a short user row. Each run verifies every request reference resolves, the unique blob count is correct, the Bash declaration remains in telemetry, and image base64 is absent.

Wall-clock milliseconds, expressed as p50 / p95 / p99 across all samples.

| Operation | Samples per checkout | Baseline 9bbd62f | Candidate |
| --- | ---: | ---: | ---: |
| Short first trace | 120 | 0.409 / 1.363 / 3.133 | 0.211 / 0.460 / 2.171 |
| Long first trace | 40 | 123.982 / 159.822 / 187.039 | 40.275 / 63.152 / 67.607 |
| Long warm trace | 160 | 20.547 / 30.561 / 36.520 | 21.360 / 32.258 / 39.411 |
| Long trace reopen | 40 | 6.378 / 9.246 / 9.682 | 6.303 / 9.156 / 9.611 |
| Long trace after reopen | 40 | 21.331 / 29.453 / 35.762 | 21.445 / 26.585 / 26.725 |

Long first traces ranged from 113.619 to 187.039 ms before and 35.013 to 67.607 ms after. Their median CPU time went from 134.492 to 45.834 ms. With tracing disabled, the median empty first-trace operation was 0.013 ms. That control includes the harness timing overhead and has no trace I/O.

On the long first trace, instrumented file opens fell from 4,099 to 2 and path stats from 24,594 to 12. The number of writes stayed 4,099. These counts measure Node filesystem API calls. Separate V8 profiles put path checks and opens among the baseline hotspots. Both fell out of the largest hotspots with the candidate, while writing, hashing, sanitizing and GC remained. Warm trace requests already deduplicated their prefix on disk, and the benchmark provides no evidence of a warm-path speedup.

The experiment compared privacy and recovery fixes alone, one joined batch write, one file open with a precomputed map of records, and a lazy file open with per-record writes. The joined batch reduced the long first trace median to 34.366 ms in the initial experiment, with process peak RSS between 228 and 237 MiB. The precomputed-map prototype measured 37.381 ms with peak RSS between 211 and 223 MiB. The final lazy approach removes the path checks and opens per blob and avoids building a second copy of a large batch or retaining a second map of records. It measured 210–214 MiB peak RSS compared with the baseline's 212–215 MiB in the final alternating runs.

## Bridge performance

Five alternating runs using 256 tool delta events of 64 KiB each per connection. Each timing sample emits four events. The active receiver drains each group before the next and must receive all 256. The stalled receiver pauses reads after the snapshot. Both variants passed the active scenario in every run.

| Operation | Samples per checkout | Baseline p50 / p95 / p99 ms | Candidate p50 / p95 / p99 ms |
| --- | ---: | ---: | ---: |
| No receiver | 320 | 0.016 / 0.029 / 0.083 | 0.013 / 0.032 / 0.083 |
| Active receiver | 320 | 0.186 / 0.444 / 0.543 | 0.186 / 0.417 / 0.551 |

The stalled receiver disconnected in 5/5 candidate runs and 0/5 baseline runs during the observation window. Peak process RSS across the three bridge scenarios was 153–159 MiB before and 86–92 MiB after. The stalled branch deliberately performs different delivery work after disconnection, so the result demonstrates the effect of bounding the backlog. Startup and active connection have five observations per checkout and provide no evidence of an improvement. An early harness variant emitted without waiting for the active consumer to drain. It delivered only six events in one candidate run before disconnecting. The final benchmark explicitly waits between active batches and still retains the sustained-stall scenario.

## Reproduction and limits

Run these commands from the candidate checkout. The benchmark accepts a path to any complete checkout, so its driver is identical across variants.

```sh
baseline=$(mktemp -d)
git archive 9bbd62f packages | tar -x -C "$baseline"
for repeat in 1 2 3 4 5; do
  node scripts/io-bench.mjs "$baseline" trace
  node scripts/io-bench.mjs . trace
  node scripts/io-bench.mjs "$baseline" bridge
  node scripts/io-bench.mjs . bridge
done
node scripts/io-bench.mjs . trace-off
node scripts/io-bench.mjs "$baseline" trace --count
node scripts/io-bench.mjs . trace --count
node --test tests/{bridge,calltrace}.test.ts
```

Raw JSON, environment, intermediate source snapshots, CPU profiles and integration results are in `../harness-research/.audit/freehand26/io/`. The harness isolates Bridge and trace costs. It does not measure model streaming latency, kernel-level call counts, actual disk persistence, or browser-side SSE backpressure. A single outbound event can exceed the backlog cap by design. Per-connection limits do not bound the sum of all connected clients' memory. Tests exercised Linux Unix sockets and a synthetic peer stall. The separate Hub/Web/Chromium integration run passed 61 tests at the point of measurement.

## Intermediate repeat at 573c9ed

A further five alternating runs on the intermediate files also included
credential-field filtering, the Pi Messages declaration summary and the
stop-on-write-error change. Results below use the same fixture and sample
counts as above. The raw samples and the corrected aggregation script are in
`../harness-research/.audit/freehand26/io/final-*.json` and
`../harness-research/.audit/freehand26/retest-io.sh`. The original aggregation
attempt treated a disconnect boolean as a timing array. Reprocessing the saved
JSON separately preserved the boolean outcomes and required no re-sampling.

| Operation | Baseline p50 / p95 / p99 ms | Candidate p50 / p95 / p99 ms |
| --- | --- | --- |
| First long trace | 123.030 / 161.399 / 179.740 | 35.025 / 56.895 / 58.327 |
| Warm long trace | 20.802 / 30.684 / 39.510 | 18.484 / 28.058 / 31.262 |
| Reopen | 6.481 / 10.177 / 12.943 | 6.465 / 9.864 / 10.822 |
| Active reader, four events | 0.208 / 0.449 / 0.703 | 0.194 / 0.424 / 0.480 |

All 20 processes completed their checks. The candidate disconnected all
five stalled readers. Baseline disconnected zero. Peak RSS for the process
covering all three Bridge conditions ranged from 153.45–154.61 MiB on
baseline and 87.58–91.18 MiB on the candidate. Only the first long trace
shows a large and consistent latency benefit in both comparisons.

A separate partial-write injection left a prefix in the blob file before
throwing. Appending more records without reopen used to corrupt the next
record as well. The failing recorder now stays off until reopen repairs
the tail. No background worker or persistent descriptor needs shutdown.
