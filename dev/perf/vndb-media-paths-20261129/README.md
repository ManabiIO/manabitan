# VNDB media path parsing: current-base component qualification

This follows the existing [PR #846](https://github.com/ManabiIO/manabitan/pull/846)
on develop `a8328cd9e62d61f5670db24164854d62fa0fa65f`. It reuses that PR's decimal
scanner and its 48 boundary tests. The runtime algorithm is unchanged from
`32c13e05c1a7fda88fd531dab40648c1978565f2`. Only local formatting differs from the
original PR. This is additional evidence for
the existing proposal, not a second optimization.

## Result and boundary

The complete **synchronous index component** is consistently faster in two fresh
Node processes on this host. The conservative reverse-order cohort saves
12.36–12.73 ms of wall time and 12.48–13.84 ms of main-thread CPU for the complete
146,570-image corpus, compared separately with two identical-source baselines.
Every main-component candidate observation is faster than both baselines in
both cohorts: 18 of 18 blocks per cohort.

This does **not** establish a complete-import speedup. Production performs index
layout and per-image writes in its speculative media worker; final restriction
runs in the importer after term processing. Worker work can overlap other import
work, and the two realms have separate JIT histories. The replay places those
operations in one warmed Node realm. Its CPU and elapsed reductions cannot be
added to, or directly deducted from, import duration.

The previous PR's full-import study remains inconclusive: its eighteen timed
VNDB imports did not establish a whole-import improvement. Those historical
results and their original frozen source are retained in the PR description.
No new browser, peak-memory, or lookup-latency claim is made here.

## Measured work

The [frozen replay](replay.mjs.txt) calls the actual current production functions:

1. `createGenerationMediaIndexWriter` for every validated image path.
2. `write` for all 146,570 image records.
3. `finish`, including the unchanged CRC sealing of all 163,034 index slots.
4. `restrictGenerationMediaIndex` with all referenced replay paths.

This executes 439,710 identifier parses per complete component observation.
Inputs are all image-directory paths and payload records from the locked VNDB
archive. The unchanged production packer validates local headers, decoded
lengths, and CRCs before measurement, including its stored-deflate-body handling.
The dense directory reader requires contiguous, increasing local offsets, so
image filtering preserves the physical order used by the production writer.
Restriction uses separately UTF-8-decoded copies of those names, matching the
separate string representation used by glossary projection rather than reusing
the directory's sliced filename strings.

The primary replay uses archive order, not a captured production glossary
reference order. The historical full-term oracle for this same fixture records
146,725 projected references and 146,570 unique paths; it does not independently
compare that complete path set with the ZIP directory. The replay's scope is the
complete validated image-directory corpus. Separate reversed and seeded-shuffle
restriction controls check order sensitivity using the same real names; their
orders are explicitly synthetic.

Both fresh processes execute six warmup blocks followed by eighteen measured
blocks, balanced across all six A/B/C permutations. A and C independently import
identical baseline source; B imports the candidate. All three arms perform the
same untimed index-construction setup before warmup. Forced GC precedes each arm
outside timing. ZIP reads, validation, setup, and complete output comparisons
are outside timing. `process.threadCpuUsage()` measures main-thread CPU in
addition to the monotonic wall timer; process-wide CPU is retained separately.

## Complete component results

Changes below are paired medians; each baseline is compared separately. Negative
changes mean less time. Absolute arm medians and all individual observations are
in the raw reports.

| Cohort  | Wall median A / B / C, ms |    B − A, ms (%) |    B − C, ms (%) | Identical control C − A, ms (%) |
| ------- | ------------------------: | ---------------: | ---------------: | ------------------------------: |
| Forward |     68.92 / 54.26 / 70.65 | −14.63 (−21.55%) | −16.67 (−23.86%) |                  +0.66 (+1.03%) |
| Reverse |     61.76 / 49.24 / 61.54 | −12.73 (−20.73%) | −12.36 (−20.08%) |                  −0.29 (−0.46%) |

| Cohort  | Thread CPU median A / B / C, ms |    B − A, ms (%) |    B − C, ms (%) | Identical control C − A, ms (%) |
| ------- | ------------------------------: | ---------------: | ---------------: | ------------------------------: |
| Forward |           68.44 / 52.66 / 70.06 | −16.23 (−23.45%) | −17.11 (−25.69%) |                  +1.67 (+2.38%) |
| Reverse |           60.54 / 47.58 / 59.88 | −13.84 (−22.51%) | −12.48 (−20.88%) |                  −0.10 (−0.18%) |

All 36 main-component blocks favor B against both A and C on wall and thread CPU,
including every arm-order stratum. The forward control is not uniformly quiet:
block 17 retains a C − A outlier of +107.28 ms wall / +108.37 ms thread CPU.
Nothing was discarded or corrected by subtracting control measurements. The
reverse cohort has much narrower control variation and independently retains
the gain. Process-wide CPU is noisier: reverse B − A is only −2.93 ms with 13 of
18 faster blocks. The result is not a qualified total-process CPU saving.

## Restriction order controls

Each workload uses two warmup blocks and twelve measured balanced A/B/C blocks.
These controls time only restriction of the already-built complete index.

| Cohort and synthetic path order | Wall B − A / B − C, ms | Thread CPU B − A / B − C, ms | Thread CPU faster blocks vs A / C |
| ------------------------------- | ---------------------: | ---------------------------: | --------------------------------: |
| Forward, reversed               |        −12.20 / −12.05 |              −12.40 / −12.08 |                           12 / 12 |
| Forward, shuffled               |          −4.77 / −6.16 |                −6.42 / −5.70 |                            10 / 9 |
| Reverse, reversed               |          −9.96 / −9.81 |               −9.63 / −10.54 |                           12 / 12 |
| Reverse, shuffled               |         −10.34 / −9.88 |               −9.63 / −10.18 |                           12 / 12 |

All order-control medians favor B. The slower individual candidate observations
in forward shuffled order remain in the record. Across both processes, the
reports retain 312 observations: 108 measured complete components, 144 measured
restriction controls, and 60 warmups. These are component runs, not imports.

## Correctness and downstream effects

Every warmup and measured arm compares the complete descriptor and every index
byte with the original production index constructor. Full selection reuses its
owned index as before. A separate reversed half-selection produces identical
restricted indexes without changing the original. The complete index remains
3,912,816 bytes with SHA-256
`a385fd324da2f40f1f414f5db4c1ffe4f624076fce240eee8ccbb3426cf3aca5`.

The helper preserves positive canonical decimal integers through
`Number.MAX_SAFE_INTEGER`; the existing callers still enforce their uint32
storage limits. Empty suffixes, overlapping namespaces, signs, zero, leading
zeroes, whitespace, exponents, non-ASCII digits, and unsafe integers retain their
previous acceptance or rejection. The existing PR's boundary tests also retain
the distinction between a missing path and invalid-descriptor errors. Current
writer tests independently cover changed reserved paths, duplicate writes,
non-string paths, upper-ID boundaries, and terminal rejection.

Only the helper changes at runtime. It removes substring and number-to-string
operations without adding a cache, allocation arena, retained state, worker,
queue, asynchronous boundary, or additional pass. CRC work, numeric index fields,
payload ownership, persistence geometry, and scheduling are unchanged. JMdict
and Jitendex's ordinary imports do not enter this dense media-index route.
These facts support the narrow component change; they do not substitute for a
measured browser peak-memory or end-to-end result.

## Local validation

Validation passes on the measured runtime source: 703 unit-test files with 15,998
passing tests and 47 intentional skips, changed-file ESLint, all four TypeScript
projects (main, test, dev, and benches), and the build check for all seven targets.
The [validation receipt](validation.json.txt) records commands, outcomes, and log
hashes.

The initial unit run passed 701 files; two native suites stopped in `beforeAll`
because the compiler was not discoverable. Loading the pinned LLVM 21 environment
and rerunning exactly those two suites passed all 21 tests. The initial build
rejected this checkout's generated `ext/lib` symlink; replacing only that symlink
with real generated files resolved the setup issue. Both initial failures and
successful reruns are retained. Neither correction changed runtime or test source.

- Unit tests: [initial full run](unit-initial.log) and [native-suite rerun](unit-native-recheck.log).
- Build: [initial setup failure](build-setup-failure.log) and [successful seven-target check](build.log).
- Static checks: [lint](lint.log), [main types](types-main.log), [test types](types-test.log), [dev types](types-dev.log), and [bench types](types-bench.log).

Current browser validation is pending CI because this host has no browser binary.
There is no new browser or end-to-end performance result.

## Runtime and provenance

Runtime: Node `v24.22.3`, V8 `13.6.233.17-node.63`, Linux x64, Intel Xeon Platinum
8573C. The two processes ran on the same shared host, which exposed nine logical
CPUs; they are order replications, not independent machines. Source-only-diff
checks require all bytes outside `getPathId` to match before running. Source
hashes are rechecked after replay; the complete archive size and SHA-256 are
checked before input preparation.

| Input or artifact               | SHA-256                                                            |
| ------------------------------- | ------------------------------------------------------------------ |
| Baseline module A/C             | `b4db4a325c344f517144d2215109cb0cc9a8588f0e2fdaa6661940fe5765a070` |
| Candidate module B              | `950a9c807f00467f3051a735efc205d97666afde27a8d1c3399805bcb5152467` |
| Fixture lock                    | `60aa981791f3b60ca17588212aea5bd3536fb8f59288855e5accd019c6e4cf89` |
| VNDB archive, 291,705,969 bytes | `da5baed5332761513dcef8d0b07ad0d9201cdd7f37831dea37e7162994ec3792` |
| Unchanged parser WASM           | `5d216041823936521f8a70b721472fb8c42052d165d771a92b59ed967d8d2695` |
| Frozen replay                   | `a56041b61c2a50454415af57a76429dbfdcf4923070be32a663b42714053990e` |
| Forward raw report              | `02dee593defd8f8d3118bbae697d3de70fc50c365c1e3a0ae971227f0a455f7f` |
| Reverse raw report              | `18e8db994691a3db190c78e00393025a2b223909d370da32e600468a73facd3f` |

- [Forward complete raw observations](forward.json.txt) and [run output](forward.log).
- [Reverse complete raw observations](reverse.json.txt) and [run output](reverse.log).
- [Exact executed replay](replay.mjs.txt).

The preliminary extracted-function micro-screen was exploratory and is not used
for the qualification above. No incomplete or failed observation occurred in
either frozen public-component cohort.

## Reproduction

Use Node 24.22.3, install identical dependencies, and build each checkout's
libraries normally. Keep the locked archive outside Git. From the candidate
checkout, copy the exact script to an executable extension and pass absolute
checkout and fixture paths:

```sh
cp dev/perf/vndb-media-paths-20261129/replay.mjs.txt /tmp/vndb-media-path-replay.mjs
node --expose-gc /tmp/vndb-media-path-replay.mjs \
  /path/to/baseline-a8328cd9e /path/to/candidate \
  /path/to/vndb_characters_by_bee.zip /tmp/vndb-media-path-forward.json forward
node --expose-gc /tmp/vndb-media-path-replay.mjs \
  /path/to/baseline-a8328cd9e /path/to/candidate \
  /path/to/vndb_characters_by_bee.zip /tmp/vndb-media-path-reverse.json reverse
```

The two output files are separate new replications. Compare each report's raw
blocks and its independent A/C control; do not pool the absolute times or add
the restriction-only controls to the main component savings.
