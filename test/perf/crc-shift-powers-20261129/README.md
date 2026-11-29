# Cache input-independent CRC shift powers

This change removes repeated polynomial squaring from the existing native source-CRC verifier. The complete verifier on VNDB's 144 glossary-reuse groups was **48.9–51.0 ms faster (7.1–7.3%) against both identical baseline controls in the reversed corpus sweep**, reproducing a larger reduction in the forward sweep. This is an isolated verifier result. It does not establish complete browser import latency, and it does not claim a JMdict or Jitendex speedup.

## Change and scope

`crc32_prepare_shift` previously rebuilt powers of the same fixed CRC polynomial whenever the next glossary length differed. It now initializes 32 powers once per parser instance and uses the selected entries for each length. The length-specific nibble tables, checksums, witness validation, source spans, admission rules, parser output, and persisted formats are unchanged.

The locked VNDB workload has 123,470 length transitions, causing 1,203,310 redundant polynomial squarings in the baseline. The candidate performs 31 squarings per instance: 93 for three workers. Each squaring has exactly 32 bit-step iterations, so initialization is bounded by 992 such iterations per instance. The initialization does not run on ordinary whole-bank CRC or on imports with no deferred verifier calls.

This is the small polynomial-power-cache subset of [held PR #910](https://github.com/ManabiIO/manabitan/pull/910), qualified independently on current develop. It does not include that draft's contiguous-run hashing, witness flattening, incremental braided CRC, or broader admission. Its older measurements are not evidence for this change.

## Identity and method

- Baseline: develop `a8328cd9e62d61f5670db24164854d62fa0fa65f`.
- Native compiler and linker: pinned Clang/LLD 21.1.8. Node: 24.22.3.
- Baseline parser WASM: 69,068 bytes, SHA-256 `5d216041823936521f8a70b721472fb8c42052d165d771a92b59ed967d8d2695`.
- Candidate parser WASM: 69,161 bytes, SHA-256 `735403f370780d413e8197a83b162a03b299b9eec86882b80b49f8c698dfd58e`.
- Baseline/candidate native source digests: `3c031270219d65283551dba28577b28d3b3184eefca4587045db8169dc7ad996` / `515c27a43eec5923f29f6b60fd9c76ad1f3e865dfbf47f00c2aa9b14722428e4`.
- Inputs are the exact archives in `test/perf/dictionaries.lock.json`; every archive and per-group verifier input was hashed. The VNDB archive SHA-256 is `da5baed5332761513dcef8d0b07ad0d9201cdd7f37831dea37e7162994ec3792`.

Both full sweeps cover every current production VNDB group: 170 groups, 665 term banks, 6,648,310 rows, and 4,267,992,967 source bytes. The production byte-balancing policy selects three workers, three media groups per worker, and a 24 MiB target. Replay is serial to isolate the verifier.

The harness intercepts the real production verifier before it overwrites glossary witnesses. It replays that exact source, bank spans, CRC signatures, row metadata, and witness array on independent A/B/C instances. A and C are byte-identical baseline controls. Four verifier calls per arm are timed for each group; allocation, inflation, parsing, copying, witness restoration, hashing, and correctness checks are outside timing. Witnesses are restored before every call. Every result, scanned/reused-byte counter, final witness CRC, immutable input, and allocation guard is checked against the original production call.

Each arm gets two excluded warmups on its first active group. Six arm orders rotate across groups. The second sweep reverses both group traversal and the order list. Raw wall time, CPU time, warmups, work counts, and heap sizes are retained. These are two complete cohorts, not repeated whole-import medians or browser measurements.

## Complete results

Values sum the mean of four measured calls per group. Negative differences favor the candidate. The reuse subgroup contains 5,648,310 rows; the 26 ordinary fallback groups contain the remaining 1,000,000 rows and never call the changed function.

| Scope                   | Sweep   |   Baseline A |  Candidate B |   Baseline C |                 B − A |                B − C |
| ----------------------- | ------- | -----------: | -----------: | -----------: | --------------------: | -------------------: |
| All 170 verifier groups | Forward | 1,093.701 ms | 1,015.541 ms | 1,065.731 ms |   −78.161 ms (−7.15%) |  −50.191 ms (−4.71%) |
| All 170 verifier groups | Reverse | 1,039.145 ms | 1,020.598 ms | 1,076.513 ms |   −18.546 ms (−1.78%) |  −55.915 ms (−5.19%) |
| 144 reuse groups        | Forward |   715.297 ms |   591.256 ms |   672.119 ms | −124.040 ms (−17.34%) | −80.862 ms (−12.03%) |
| 144 reuse groups        | Reverse |   691.839 ms |   642.949 ms |   693.908 ms |   −48.891 ms (−7.07%) |  −50.960 ms (−7.34%) |
| 26 ordinary groups      | Forward |   378.405 ms |   424.284 ms |   393.613 ms |  +45.880 ms (+12.12%) |  +30.672 ms (+7.79%) |
| 26 ordinary groups      | Reverse |   347.305 ms |   377.650 ms |   382.605 ms |   +30.344 ms (+8.74%) |   −4.955 ms (−1.30%) |

The identical controls drift: C/A is −2.56% in the forward full sweep and +3.60% in reverse. Also, the full-sweep schedule does not balance positions within the 26-group ordinary subset: B is last in 12/26 forward groups and 11/26 reverse groups. The apparent ordinary penalties therefore required a separate control.

### Balanced ordinary-path control

All 26 ordinary inputs were replayed resident, with **all six arm permutations twice for every individual input**: 12 triplets per group, two excluded warmups per arm per group, and 936 measured calls. Independent zlib inflation outside timing produced the exact source/spans/signatures hashes from the full sweeps. The candidate's new power table is never accessed in this lane. All CRCs, guards, immutable input bytes, and source alignment matched.

| Comparison    | Paired median difference for all 26 groups | Paired median change | Aggregate change |
| ------------- | -----------------------------------------: | -------------------: | ---------------: |
| B/A           |                                  +6.253 ms |              +2.315% |          +1.932% |
| B/C           |                                  +1.137 ms |              +0.425% |          +1.178% |
| Identical C/A |                                  +1.060 ms |              +0.439% |          +0.746% |

These mildly positive point estimates are disclosed; they do not prove zero overhead. The +30–46 ms ordinary-path penalty from the streamed sweeps was not reproduced under this balanced schedule. The measured reuse benefit is substantially larger than these resident-control estimates. Binary inspection and complete parser parity below constrain mechanisms by which other work could change.

### Initialization and earlier observations

An initial first/middle/last-group pilot used 12 balanced triplets, with two excluded warmup triplets. Its warmed three-group paired reductions were 1.019 ms versus A and 1.093 ms versus C. This pilot alone was not considered sufficient; it led to both complete sweeps.

The pilot also retained 12 fresh-instance triplets on the first group. The compiled modules were already warm, but native static tables were fresh. Candidate paired medians improved by 1.020 ms versus A and 0.769 ms versus C. This includes table initialization; it is not a cold browser startup test. Full-sweep and ordinary-control first calls are retained too. For example, the ordinary lane's first-ever calls were A 10.890 ms, B 10.516 ms, and C 10.613 ms. Single observations do not establish a cold-start effect. The 31-squaring/992-bit-step bound describes the added one-time work without extrapolating those timings.

The first full replay attempt incorrectly assumed every deferred call had nonzero row metadata. It stopped at group 23, a legitimate ordinary verifier fallback. The harness was corrected to preserve that path with `rowCount=0` and null metadata/witness pointers. The failed report, log, and exact runner are archived; its partial timings are excluded from every result above. Product code did not change between the failed attempt and the two complete sweeps.

## Correctness, memory, and unchanged paths

An independently implemented compressed-parser oracle compared all three complete corpora, using current production archive-media discovery and byte grouping. It matched complete owned outputs and typed-array bytes, content/lookup descriptors, intern plans, prepared indexes/routes, projected media columns, every non-timing profile counter, CRC work/admission, and every group's WASM heap size. Sources and artifacts were hashed before and after the run.

| Corpus   |      Rows | Groups |     Deferred verifier calls | Maximum WASM heap, both arms |
| -------- | --------: | -----: | --------------------------: | ---------------------------: |
| JMdict   |   528,299 |     12 |                           0 |             43,384,832 bytes |
| Jitendex |   436,555 |     22 |                           0 |             76,087,296 bytes |
| VNDB     | 6,648,310 |    170 | 170: 144 reuse, 26 ordinary |             45,219,840 bytes |

All 204 groups and 7,613,164 rows matched. VNDB scanned 1,113,759,676 bytes and reused 3,154,233,291 bytes in both arms. JMdict and Jitendex never execute the changed function on these current inputs.

The module adds 93 encoded bytes and 132 bytes of static storage. Linker alignment shifts the heap base and static decoder by 144 bytes; 8/16-byte alignment is preserved. Fresh memory remains 131,072 bytes, and every observed full-parser and verifier heap size is identical between arms.

The archived `analysis/binary-identity.json` records every function body's hash and the exact relocation normalization. Of 52 bodies, 42 are byte-identical, including `crc32_bytes` (containing both serial and braided implementations), `crc32_update_gap`, `inflate_and_join_term_banks`, `inflate_zip_media_batch`, `libdeflate_deflate_decompress_ex`, and `build_decode_table`. Apart from the verifier, the nine changed bodies become byte-identical after replacing only four listed `i32.const` relocation values: heap/stack base, decoder address, BSS initialization guard, and BSS zero-fill length. Function indexes and the remaining standard sections are unchanged; the global section changes only the aligned stack-base initializer.

The 32-entry cache has no dictionary-dependent data, eviction policy, allocation, or cross-call source references. All reads are bounded by the 32 bits of a `uint32_t` length. It survives heap resets safely. WASM memory is shared, but each parser worker instantiates its own internally defined memory and runs native code with one executing owner. Verification finishes synchronously before borrowed output is published. The initialized flag uses the existing CRC tables' ownership model; it is not a promise of arbitrary concurrent entry into one instance.

The focused CRC suites passed 23 tests across two files: five in `term-bank-crc.test.js`, eighteen in `term-bank-source-crc-reuse.test.js`. The added independent GF(2) matrix oracle covers every length bit, `0xffffffff`, zero, mixed-bit lengths, varied CRC states, initialization, and heap reset. Existing zlib, source-corruption, witness-validation, and reuse tests remain in place. Broader repository validation is recorded in the PR. Browser execution was unavailable in this environment, so no browser timing or correctness result is claimed here.

## Reproduction and provenance

The compact machine-readable summary is `summary.json`. `evidence-index.json` lists the exact byte count and SHA-256 of every file in the deterministic `evidence.tar.gz` archive. It contains raw reports, logs, exact measured runners/helpers, the failed attempt, pilot input manifest, complete binary identity analysis, and both independent reviews. It excludes the large input captures and unrelated experiments.

The measured CRC helper was changed later for the independent all-corpus parity run, after the forward sweep and after the reverse process had imported it. The archive restores the **exact measured helper** (`91f40d16f89228bb7deb551f81042a220eb659ecffb1b72ad499782362950673`) at the CRC runners' original relative path. Parity uses its separately preserved helper (`f7043813000f423a87ea3f7380c1f3d195a4785d7968a99062f7ed0c531edf98`). The helper hashes recorded in both full reports match the archived helper, so the later version is not relabeled as measured. The pilot predates runner self-hashing; that limitation is recorded in the index.

Prepare an untouched baseline checkout at the commit above and a candidate checkout, install their pinned dependencies, and run `npm run build:libs` in both so `ext/lib/term-bank-parser.wasm` matches each checked-in native manifest. Put the three locked archives in one cache directory. The existing `node dev/perf/prepare-dictionaries.js jmdict jitendex vndb` can populate the candidate's `builds/e2e-dictionary-cache`. Pinned native regeneration, when needed, is `npm run build:dictionary-wasm -- --write` using Clang/LLD 21.1.8.

Use Node 24.22.3 to reproduce the recorded runtime and standard `tar` to unpack the archive. Run without competing CPU-heavy work:

```sh
node test/perf/crc-shift-powers-20261129/reproduce.mjs \
  --baseline-root /absolute/path/to/baseline \
  --candidate-root /absolute/path/to/candidate \
  --cache-dir /absolute/path/to/e2e-dictionary-cache \
  --out /absolute/path/to/new-results
```

The launcher verifies the archive, every original file, both native manifest source digests, and both packaged/copied parser WASM hashes. It refuses an existing output directory and changes only root/cache configuration in extracted working copies. It records each such change and resulting SHA-256 in `portable-provenance.json`. Original measured files remain unchanged in the archive. It runs forward, reverse, balanced ordinary control, and independent parser parity sequentially; new reports are under `results/`. The generated path changes necessarily produce new runner/helper identities and are not presented as the old measured bytes.

Use `--prepare-only` to verify/extract and inspect configuration without running benchmarks. `--phase forward`, `reverse`, `ordinary`, or `parity` runs one lane. `--phase pilot` regenerates the three large pilot captures, checks their binary hashes against the retained manifest, and runs the warmed/fresh-instance pilot. The archived capture helper is the later support version with the ordinary-fallback fix; that support-script provenance is explicit in the index. Do not execute the archived failed-attempt runner as a valid benchmark.
