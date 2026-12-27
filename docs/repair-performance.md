# Freehand repair performance on Pi 1.12.0

The full matrix on the candidate before the session shutdown fix completed 115 of 115 isolated SDK processes and sent all 2,460 expected loopback requests. The comparison covers ordinary prompts and valid edits. Large Bash output took longer at the median. This run does not establish a general change in latency.

## Reproduce the comparison

Use the candidate checkout and an installed Pi 1.12.0 SDK. Run from the repository root. All prompts, sessions, and responses are synthetic. Use an empty results directory and an existing scratch directory on the filesystem you want to measure.

```bash
baseline="$(mktemp -d)"
mkdir -p .audit
scratch="$(mktemp -d "$PWD/.audit/repair-bench.XXXXXXXX")"
sdk="$HOME/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js"
git archive d34db62abfa8ae768e824813ea2a5dd91f583a87 packages |
  tar --extract --directory "$baseline"

node scripts/bench-pi.mjs --sdk "$sdk" \
  --baseline "$baseline/packages/pi-freehand-ext/src/index.ts" \
  --candidate "$PWD/packages/pi-freehand-ext/src/index.ts" \
  --out "$scratch/measured" --scratch "$scratch" \
  --runs 5 --turns 12 --bodies --pair-prompt
```

The candidate in the full matrix has these source SHA-256 digests. The later shutdown correction changes the index digest.

| File | SHA-256 |
| --- | --- |
| `packages/pi-freehand-ext/src/index.ts` | `c1b22a711c55a1c44e305494b41609fad44389da74a25f1f1a29eb2a057e72df` |
| `packages/pi-freehand-ext/src/transcript.ts` | `7663e0931be5cc79e845c6ba0a898c1e16364c04d65061f27f77044ff8602a1c` |

The 2026-12-27 run used Node 26.13.1, ext4, and six available AMD EPYC-Rome CPUs. Host one-minute load ranged from 3.19 to 7.12. The runner interleaves native Pi, the archived baseline, and the candidate, rotates their order, and reverses after each full rotation. Every applicable workload has five new processes per variant. Eleven of the twelve prompts in each process contribute to the warm percentiles. Native Pi has no editable draft, so it skips the edit workload. The [benchmark reference](bench-pi.md) describes inputs, counters, and the profiling and growth options.

## Full matrix before the session shutdown fix

| Workload | Warm p50 native / baseline / candidate ms | Warm p95 baseline / candidate ms | CPU p50 baseline / candidate ms | Final journal bytes baseline / candidate |
|---|---:|---:|---:|---:|
| edits | — / 5.73 / 5.87 | 18.35 / 23.41 | 13.45 / 13.24 | 45,610 / 45,770 |
| image | 47.06 / 50.96 / 48.52 | 76.28 / 74.62 | 72.33 / 67.85 | 22,118 / 22,278 |
| large | 15.46 / 23.98 / 23.67 | 43.03 / 44.69 | 25.47 / 24.20 | 1,143,768 / 1,143,928 |
| long | 18.73 / 19.38 / 18.95 | 50.43 / 44.49 | 23.46 / 23.58 | 353,770 / 353,929 |
| short | 6.18 / 7.01 / 5.70 | 28.53 / 25.16 | 10.64 / 8.66 | 20,367 / 20,527 |
| tool-output | 62.02 / 81.42 / 90.02 | 122.55 / 118.82 | 73.32 / 80.55 | 448,206 / 448,372 |
| tools | 41.02 / 48.24 / 48.28 | 68.74 / 62.11 | 47.07 / 48.10 | 78,571 / 78,732 |
| trace | 4.58 / 5.50 / 5.65 | 18.80 / 21.35 | 13.71 / 13.90 | 20,367 / 20,527 |

Candidate minus baseline medians for the five paired large Bash-output processes ranged from −20.80 to +20.61 ms. Four pairs were slower. The pooled median rose from 81.42 to 90.02 ms and median Pi process CPU rose from 73.32 to 80.55 ms. The pooled p95 improved in this comparison. It rose in both earlier candidate runs, from 97.06 to 117.15 ms and from 101.63 to 158.88 ms, at different source hashes. Keep the large output latency as an open regression risk. The full matrix did not isolate its cause.

The short workload had a lower median in four of five process pairs in the full matrix. Its paired deltas ranged from −2.65 to +1.26 ms. All workloads had paired process medians in both directions. The table pools correlated prompts within each process. Its tail percentiles describe the sample. The earlier runs had different image and large history results, so the measurements do not establish an overall speedup.

| Metric | Native Pi | Baseline | Candidate before shutdown fix |
| --- | ---: | ---: | ---: |
| Short cold process to first request, median ms | 1,117 | 1,203 | 1,125 |
| Large peak RSS, median MiB | 207 | 288 | 289 |
| Large GC time per process, median ms | 19.86 | 23.72 | 17.81 |
| Large logical read bytes per warm prompt, median | 1,027 | 1,131,088 | 1,130,866 |
| Large logical write bytes per warm prompt, median | 1,064,727 | 2,196,563 | 2,196,723 |
| Large final draft bytes, median | 0 | 1,134,932 | 1,134,932 |
| Large final request bytes, median | 1,063,770 | 1,065,018 | 1,065,178 |
| Large tool-output peak RSS, median MiB | 209 | 261 | 260 |
| Large tool-output GC time per process, median ms | 30.76 | 24.29 | 28.31 |

CPU covers the Pi process and its threads. Bash children and the loopback provider contribute to the wall clock. Logical I/O includes sockets and cached file I/O. The candidate still reads and hashes the draft and writes a full replacement. For a changed draft, it compares only the candidate and current prefix. It validates and appends the native suffix when committing the replacement. This removes the suffix from the draft comparison. The full request comparison checks observable behavior for the sampled valid edits. The measurements do not isolate the cost of this change. Its final journal medians are 160 to 166 bytes larger than the baseline. The system prompt adds 160 bytes of content. The journal sizes also vary with record metadata.

## Request equality and token size

The runner verifies actual request counts, the Bash-only tool list, message order, image counts, deletions, and complete tool call and result pairing. The trace workload also verifies matched request and response records and valid blob references. Digests of normal request bodies agree between Freehand versions after substituting the one intended system prompt change and normalizing paths and elapsed seconds. A separate comparison checked 168 of 168 complete saved body pairs after the same substitutions. The original bodies retain the full system prompt.

The short workload's first and last text counts were 437 and 967 tokens on the baseline, 466 and 996 on the candidate, and 470 and 525 on native Pi. The estimate uses `js-tiktoken@1.0.21` with `o200k_base` for message text and normalized local paths and elapsed seconds. It excludes protocol framing and tool schemas. The local Provider reports fixed usage. The experiment cannot measure billing, remote latency, or cache hits.

## Earlier measurements and rejected optimization

A separate baseline CPU profile places full draft publication, hashing, and file writes among the larger measured Freehand costs. On the 1 MiB workload, one process recorded about 20 ms in the publication frame itself, 20 ms in the write buffer beneath it, and 13 ms in the hash frame across twelve prompts and startup. Sampled time also appears in draft reads, native projection, and telemetry. This profile locates existing work. It does not explain the measured candidate's large Bash-output delta. Another process estimating tokens ran on the same host during this profile and the growth run.

The 220-prompt growth run used one process per variant and measured native Pi and the archived Freehand baseline. From turns 11–40 to turns 191–220, median latency rose from 4.43 to 6.65 ms on native Pi and from 4.49 to 8.73 ms on Freehand. Native Pi used 209 MiB peak RSS and a 169,357-byte journal. Freehand used 259 MiB peak RSS, a 324,044-byte journal, and a 186,533-byte transcript. Total observed GC was 73.96 ms native and 77.84 ms Freehand. Both histories grow throughout the run. These measurements give no fixed-history retention bound.

A publication prototype reused one encoded Buffer for hashing and writing the formatted JSON. It preserved the file bytes and SHA-256. In nine alternating pairs of 32 writes, the current string path took 3.17 ms per 776,998-byte ASCII write and the Buffer path took 3.47 ms. Their observed ranges were 3.04–3.24 ms and 3.36–3.66 ms. With 1,928,998 bytes of Unicode the corresponding medians were 8.48 and 9.99 ms, with ranges of 8.29–9.05 ms and 9.67–10.28 ms. The microbenchmark excludes journal append, rename, and Pi. The candidate keeps the string path. It also keeps full byte hashing. [The metadata experiment](bench-pi.md#baseline-profiling-and-a-rejected-shortcut) found different draft contents with the same filesystem metadata.

The benchmark does not cover malformed draft latency, repeated recovery, large-image processing, or long-running final candidate sessions. The image fixture is one pixel. Runtime and privacy behavior during repair is covered by the [recovery checks](recovery.md). On the measurement host the ignored `.audit/bench/` directory holds the raw measurements and evidence in `release/`, `release-wire.log`, `release-metrics.json`, `candidate/`, `hardened/`, `profile/`, `growth/`, and `publication.jsonl`. The rerun command recreates the workload matrix with new synthetic data.

## Confirmation after the session shutdown fix

The narrow rerun pins `index.ts` at `7c19490da845d30d71ccc5a68d9226f893fd3c815c8e118dcc00589aebd0ade8`. The `transcript.ts` digest is unchanged from the full matrix. The run used the same Pi SDK and Node versions, with one-minute host load from 4.42 to 7.19. To repeat it, use the same command with a new `--out` directory and add `--variants baseline,candidate --scenarios short,tool-output,edits`.

All 30 processes completed, and the local Provider received all 720 expected requests. The benchmark's normal-request digests match under the same normalization as the full matrix. A separate comparison matched all 72 saved complete request pairs after substituting the intended prompt clarification and normalizing local paths and elapsed time.

| Workload | Warm p50 baseline / candidate ms | Warm p95 baseline / candidate ms | CPU p50 baseline / candidate ms | Paired process p50 delta range ms |
| --- | ---: | ---: | ---: | ---: |
| Short | 5.66 / 5.56 | 20.97 / 16.33 | 12.00 / 13.05 | −1.01 to +0.30 |
| Large Bash output | 84.71 / 72.54 | 117.05 / 116.13 | 77.92 / 64.32 | −33.45 to −7.36 |
| Edits | 5.96 / 5.64 | 10.97 / 16.28 | 13.16 / 13.50 | −1.90 to +0.33 |

The large Bash-output median decrease occurred in all five process pairs, the reverse of the increase in four of five pairs before the shutdown fix. Its p95 was close in the narrow rerun. The size and direction of the median change vary across runs. The benchmark does not exercise the repaired `/new` lifecycle, so it cannot attribute the latency difference to the shutdown fix. Editing showed a higher pooled p95 while the per-process median spread crossed zero. Overall performance and the mechanism behind the large-output variation remain inconclusive.

Large Bash-output median peak RSS was 260 MiB baseline and 257 MiB candidate. Median observed GC time was 22.98 and 24.36 ms per process. The final large Bash-output journal medians were 448,211 and 448,364 bytes. Raw results and byte comparisons on the measurement host are in `.audit/bench/shutdown/`, `.audit/bench/shutdown-metrics.json`, `.audit/bench/shutdown-paired.jsonl`, and `.audit/bench/shutdown-wire.log`.
