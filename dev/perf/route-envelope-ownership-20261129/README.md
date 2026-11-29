# Reuse lookup-route envelopes after synchronous writer selection

## Change and scope

The route cache previously copied every freshly encoded lookup envelope, even
after its shard had selected `SyncImportIndexWriter`. That writer only reads
the source bytes. The change retains the same complete envelope after this
concrete writer has been selected. Unresolved writers, asynchronous writers,
and transferring worker writers retain the previous independent-copy behavior.

The gate uses the selected writer, not the source-size hint. The public source
hint can change before a queued write opens its writer; using that hint to infer
future ownership would be unsafe. A selected synchronous writer remains the
owner until its queued writes finish. Finalization writes a separate file
header and closes the writer; rollback abandons the queue and invalidates the
route. Every encoded envelope owns its complete buffer, so adoption does not
retain unused backing capacity. The existing cache budget, routing filters,
persisted bytes, lookup behavior, and worker path remain unchanged.

This is an isolated component result. There is **no whole-import timing claim**
and no stable speed percentage. No work is moved to another phase or worker.

## Recorded JMdict work

Baseline: `a8328cd9e62d61f5670db24164854d62fa0fa65f`.
The only measured production change is the small route ownership patch in
`ext/js/dictionary/term-record-opfs-store.js`.

The pinned JMdict archive is the November 22, 2026 English release:
15,645,766 bytes, SHA-256
`3a614c92cfa747946de8422fc408d6d93926ba76541df66e434b24976a10160f`.
It imports 528,299 rows in the observed twelve-envelope schedule. The exact
lookup sidecar is 23,748,952 bytes, including its 40-byte file header.

An untimed/attribution Node adapter ran the real importer, parser, codec and
writer modules with memory SQLite and disk-backed OPFS-shaped handles. Its
first two envelopes were recorded before writer selection; the remaining ten
had an actual `SyncImportIndexWriter`. The browser component replay uses that
observed schedule, not a newly measured full-browser writer schedule:

| Envelope ownership                                | Envelopes |      Bytes |
| ------------------------------------------------- | --------: | ---------: |
| Before writer selection, still copied             |         2 |  3,487,616 |
| After synchronous selection, adopted by candidate |        10 | 20,261,296 |
| Total cached envelope bytes, both variants        |        12 | 23,748,912 |

Thus this observed import and its replay avoid exactly **20,261,296 cumulative
copied/allocated bytes**. This is not a peak-memory measurement. Actual browser
writer-opening timing can change how many early envelopes still need copies;
each envelope cached after synchronous writer selection receives the same
benefit.

An independent readback compared the complete baseline and candidate index
bodies after finalization. Both have SHA-256
`97394abac774d7042fc07d3651dfa3190f3fed8cb4ff44df935b4567b6530252`
after the 40-byte file header. Their full-file hashes differ because that header
contains a random generation ID. Both imports published all 528,299 rows.

## Browser component observations

The fixed cohort used Node 24.20.0 and Chromium 153.0.8010.12, with one fresh
browser context and module worker per observation. A and C loaded identical
baseline source; B loaded the ownership candidate. Six blocks used the orders
ABC, BCA, CAB, CBA, ACB, BAC. There were no discarded observations or replacement
runs. The first candidate observation is retained below.

The timer surrounds the twelve production `_recordExactLookupRouteChunk`
calls. Exact envelopes and valid prepared filters are ready before the timer.
Every observation verifies all cached bytes and headers, filter identity, the
cache budget, whole-buffer ownership, 528,299 rows, and twelve chunks after the
timer. There is no OPFS operation or other replacement work in this component.

| Block | Order |  A, ms |  B, ms |  C, ms | A minus B, ms | C minus B, ms |
| ----- | ----- | -----: | -----: | -----: | ------------: | ------------: |
| 0     | ABC   | 76.560 | 11.120 | 79.080 |        65.440 |        67.960 |
| 1     | BCA   | 96.740 |  1.955 | 16.615 |        94.785 |        14.660 |
| 2     | CAB   | 30.070 |  2.445 | 13.235 |        27.625 |        10.790 |
| 3     | CBA   | 41.625 |  2.015 | 13.020 |        39.610 |        11.005 |
| 4     | ACB   | 12.205 |  2.045 | 13.270 |        10.160 |        11.225 |
| 5     | BAC   | 14.365 |  2.015 | 14.125 |        12.350 |        12.110 |

Each of the six candidate observations is faster than both matched baseline
controls: twelve comparisons, with observed savings from 10.160 to 94.785 ms.
These are six candidate samples, not twelve independent candidate samples.
The same-source A/C differences are large, so the cohort does **not** establish
a stable magnitude or percentage. The evidence supporting this small change
is the consistent direction against both controls and the directly verified
removal of more than 20 MB of copying/allocation without replacement work.

[The original observations](observations.json) preserve all eighteen unrounded results and all twelve
matched differences. [The provenance manifest](manifest.json) records source, fixture and harness
identities. Those source hashes were assembled after execution from the
unchanged, reviewed runtime diff; the original runner did not perform automatic
pre/post source checks. `acquisition-driver.mjs.txt` preserves that exact
original runner. `acquisition-worker.mjs.txt` preserves the exact measured
worker bytes.

Final lint required one extra newline in the runtime conditional. The original
measured patch and SHA remain in the manifest; the final formatted SHA is
recorded separately. A TypeScript lexer comparison excludes trivia and verifies
that every token remains identical. This formatting change was not retimed.

The [portable replay](../../../test/perf/route-envelope-ownership-20261129/replay.mjs) was prepared afterward. It replaces absolute acquisition
paths with arguments and adds prospective pre/post fingerprints of runtime
inputs. Its functional smoke is separate from the fixed cohort above. Do not
attribute those newer fingerprint checks to the original measurements.
That later smoke recorded A/B/C totals of 72.940/11.610/11.930 ms, including
only a 0.320 ms difference between B and C. Although its purpose was functional
verification, this observation further rules out treating the earlier observed
minimum as a reliable per-run saving floor. All smoke observations are retained
in `validation.json`; they are not folded into or substituted for the fixed
cohort.

## Reproduce with an ordinary import

Use the baseline checkout above and the candidate checkout. Install their locked
dependencies and generate libraries with `npm ci` and `npm run build:libs`.
Use the same pinned Node/Playwright runtime for both arms. The repository's
`node dev/perf/prepare-dictionaries.js jmdict` prepares and SHA-verifies the
pinned archive without adding it to Git.

Build/load the baseline extension in a fresh Chromium profile and import that
archive through the normal dictionary settings page. After import finishes,
run this in the settings page's DevTools console to export its actual sidecar.
The fresh profile avoids ambiguity with old or retired dictionary generations:

```js
await (async () => {
  const matches = [];
  async function visit(directory) {
    for await (const handle of directory.values()) {
      if (handle.kind === "directory") await visit(handle);
      else if (
        handle.name.endsWith(".mbti") &&
        decodeURIComponent(handle.name).includes("JMdict [2026-11-22]")
      )
        matches.push(handle);
    }
  }
  await visit(await navigator.storage.getDirectory());
  if (matches.length !== 1)
    throw new Error(`Expected one JMdict sidecar; found ${matches.length}`);
  const file = await matches[0].getFile();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = "jmdict-route.mbti";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
})();
```

Run the portable replay from the candidate checkout, supplying the exported
file and an unused output directory:

```sh
node test/perf/route-envelope-ownership-20261129/replay.mjs \
  /absolute/baseline-checkout \
  /absolute/candidate-checkout \
  /absolute/jmdict-route.mbti \
  /absolute/route-replay-results
```

The replay records the newly captured full-file hash and the body hash after
the random generation header. A recapture need not match the original
full-file hash. It must still pass the twelve-chunk, row-count, complete-byte,
filter and cache-accounting checks. A different production grouping should
be investigated, not silently relabeled as this exact observed schedule.
Append `--smoke` to run only one ABC block for functional verification; its
output explicitly excludes its timings from qualification evidence.

## Functional validation

The new tests cover unresolved-writer/source-hint changes, real worker-buffer
transfer, synchronous byte sharing, rollback invalidation, and successful
store finalization/publication/exact lookup using an adopted envelope. The
integration case also proves persistent index byte parity and invalidation on
a new import session.

Single-pass Node adapter checks also imported the complete pinned Jitendex and
VNDB dictionaries with media enabled. They hash every newly encoded envelope
before publication and compare every persisted envelope and retained cache
body afterward. These are correctness/activation checks, not timing comparisons
or replacements for browser persistence tests. The adapter uses memory SQLite,
disk-backed OPFS-shaped handles and skips image metadata decoding.

| Dictionary | Published terms | Published media | Verified persisted envelopes | Verified envelope bytes | Observed adopted bytes |
| ---------- | --------------: | --------------: | ---------------------------: | ----------------------: | ---------------------: |
| Jitendex   |         436,555 |             236 |                           22 |              23,590,812 |             21,074,156 |
| VNDB       |       6,648,310 |         146,570 |                          192 |             401,899,752 |                      0 |

Jitendex selected the synchronous writer after three initial copies and adopted
nineteen later envelopes in this run. VNDB retained the previous behavior: its
192 route calls saw eleven unresolved writers and 181 transferring worker
writers; none adopted bytes. All 28 cached VNDB envelopes remained independent
copies. No Jitendex or VNDB speed claim is made.

Final focused validation passed 256 tests in four files. All four TypeScript
projects, changed-file ESLint, seven dry-build targets, and the portable
functional smoke passed. The full suite's initial unrestricted invocation was
killed without a verdict. A single bounded follow-up completed with 15,949
passes, 47 skips, and five 5-second timeouts in unchanged parser/display tests.
Exactly those five cases then passed once on the candidate and once on the
frozen baseline with the original timeout/assertions and identical settings.
The complete-suite result remains a timeout-bearing result; it is not
relabeled as green. Normal hosted CI must still close that gate.

[The validation receipts](validation.json) record the commands, results, limitations and receipt hashes;
`validation-logs` preserves the full-suite and focused verification output.
