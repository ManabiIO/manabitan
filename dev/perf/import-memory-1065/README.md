# Current-base group-local memory qualification

This diagnostics-only protocol compares the pinned product candidate `01022477a6a31188bfdc947da540269e4d19524f` with its exact `develop` baseline `0e1821bb97b87c675794b05a538a602b7e6fcae9`. The workflow is limited to the same-repository PR branch `diagnostic/group-local-memory-1065-20261203`; the manifest fixes both product inputs and corpus/browser versions. It has `contents: read`, no secrets, no publish/sign/release steps, and retains artifacts only.

Each of two separate hosted runners per dictionary performs six observations in three adjacent pairs. Runner 1 uses `ABBAAB`; runner 2 uses `BAABBA`. All six observations must qualify. The existing observer, raw-scan independent audit, five-scan minimum, 250 ms scan/bracket coverage limits, and 25 ms sampling interval remain unchanged. Per dictionary, the median paired PSS and private-memory increase must each be at most 5%, and every pair must be at most 10%.

Every observation verifies the exact package hash against the package built from its pinned source SHA, browser version, production-default import validation, public lookups, restart, and every media payload. Route receipts are extracted from importer phase logs. Jitendex candidate observations must show a positive group-local chunk count and zero fallback; baseline must not use that route. JMdict on both arms must show zero group-local chunks and its existing `dedupPerGroupCount` of 10.

The memory observer perturbs timing. These results qualify only sampled process-tree PSS/private memory over the marked import window; they make no latency claim. The workflow is verification only and is not intended to merge.
