# Dictionary Runtime Contracts

## Publication and Health

SQLite metadata and OPFS storage have one runtime owner. Import publication keeps
the existing journal and storage-finalization order. A successful metadata commit
assigns `storageGenerationId` from the owning import session. Display titles and
physical storage names are not publication identities.

Durable `dictionaryStorageHealth` rows bind to that generation. A replacement
moves the old title to its recovery title and the staging title to the final title
in one metadata transaction, including health and auxiliary rows. Runtime mappings
publish after commit. Cleanup of old physical storage is best effort. Legacy
unbound health applies only to legacy summaries.

New imports can store delta-coded inline block runs inside compressed MRF6
records. Readers restore the original run offsets before validating MRF5 fields.
V9 lookup indexes can also store zigzag-encoded row and sequence deltas in
separate byte planes inside Zstd columns. The key-length prefix is unchanged.
Readers restore the delta words before validation, exact lookup or index repair.
Existing dictionaries remain readable without migration. Downgrading to a build
that predates either flag may require reimporting dictionaries written with it.

A recovered rollback whose journal cannot yet be removed remains a mutation
barrier. Reads stay available, but dictionary deletion, title replacement and
destructive startup cleanup wait until recovery releases that journal. Otherwise
a later recovery could try to restore checkpoint files removed by those actions.
Purge retains its explicit full-reset behavior.

Completed updates retain their explicit `updateSessionToken` completion receipt
without `transientUpdateStage`. Startup restoration clears the interrupted
operation's token instead of reporting it as a successfully completed update.

## Archive Filename Identity

Raw UTF-8 filename aliases preserve legacy media references. They cannot rename
root dictionary data files: index, numbered banks and built-in import artifacts
must each have one filename identity. Conflicting decoded and raw names are
rejected before creating a summary or starting storage work, so one physical ZIP
entry cannot supply two numbered banks or different data-file roles. Archive
admission and bank discovery share the same bank patterns.

## Request Ownership and Outcomes

Settings sessions have owner IDs; each import has a separate operation ID.
Cancellation targets an operation, never an ambient active import or queue slot.
Releasing one settings owner cannot cancel another owner's work. Owner release
detaches frontend observation and requests cancellation; it does not prove that
the worker stopped or rolled back. Keep the worker response relay until an
authoritative terminal outcome or receipt reconciliation, so publication which
already won the cancellation race is still announced. A failed response packet
does not end mutation observation.

Owner release also aborts that owner's pending archive downloads. Download
cancellation listeners are detached on every terminal path. Proven failures
before runtime dispatch release ownership immediately. Transport owners identify
locally proven untransferred failures explicitly. After a possible transfer, an
acknowledgement failure retains ownership for cancellation and reconciliation
because runtime admission may already have occurred.

The bounded worker receipt registry supports response reconciliation without
replaying a mutation. Successful publication also persists the operation ID in
the committed summary, permitting exact reconciliation after a worker restart.
A title match alone is insufficient. Deleted or superseded receipts and
unconfirmed rollbacks remain `unknown`; they must not be reported as confirmed
failure or retried automatically. Post-publication housekeeping failures are
warnings, not failed imports.

The owning SQLite connection can see staged summaries before commit. Durable
receipt queries therefore return no publication while its import transaction is
open. A stale-worker query for an operation still queued or running in the current
worker stays `unknown`; it must not adopt staged metadata as a completion receipt.
If SQLite rollback fails, the receipt fence remains held through asynchronous
storage cleanup until the uncertain connection is released and quarantined.

A successful explicit purge supersedes earlier ended operations whose storage
outcome remained unknown. Retire only the same settled operations belonging to
disconnected owners. Preserve connected sessions, downloads, live mutation
relays, failed purges, and outcomes arriving after the purge started. Superseding
ownership does not turn an unknown outcome into confirmed publication or rollback.

Dictionary update notification recovery owns cache invalidation independently
of the coalesced update cause. If invalidation or refresh fails after a committed
mutation, retain both obligations and retry without replaying the mutation. An
older successful invalidation or refresh cannot acknowledge a newer failed one.

Completed title replacements retain generation-bound update metadata. Startup
and live settings reconciliation use the same receipt predicate before pruning
old-title preferences. Recover aliases, enablement, order, selectors, and generated
Anki markers with the normal settings operations. Preserve newer target settings,
never migrate a still-installed source, and retain ambiguous source preferences
rather than choosing a target. Failed page-side migration cannot delete the old
preferences.

## Lookup Availability and Repair

Interactive term lookup uses `repairMode: 'background'`. Maintenance callers may
explicitly await repair. Repairs are single-flight per dictionary, serialized
across dictionaries, generation-fenced, cooperatively cancellable, and joined
before destructive storage mutation. Transient failures use bounded backoff.

An unavailable dictionary cannot contribute an ordinary cached miss. Query caches
and readiness markers retire together on health transitions. Record accessors
decode only requested cached UTF-8 keys; complete record reads never depend on
JavaScript index construction or warmup. Terms responses carry
`dictionaryAvailability` when results may be incomplete, including healthy
sibling results. Lookup-owned observations survive repair finishing before the
response is delivered. Search and hover preserve that status, avoid speculative
shortening, and allow a later hover at the same source to retry.

Confirmed authoritative damage requests reimport. Repair or transient filesystem
failure instead reports temporary unavailability. Neither silently appears as
"No results". Availability notifications belong to the current display token.

## Media Readiness

Database readiness does not require SVG WASM or fonts. The SVG renderer prepares
those resources lazily with retryable single-flight initialization. Raster media
does not depend on that initialization. Rendering owns native handles and copies
pixels before freeing or transferring them; failure does not poison term lookup.

## Implementation References

- [Database publication and health](../../ext/js/dictionary/dictionary-database.js)
- [Record availability and repair](../../ext/js/dictionary/term-record-opfs-store.js)
- [Import operation ownership](../../ext/js/background/offscreen-dictionary-worker.js)
- [Lazy media rendering](../../ext/js/dictionary/dictionary-media-renderer.js)
