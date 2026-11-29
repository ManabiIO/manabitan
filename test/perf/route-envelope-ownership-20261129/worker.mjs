/* SPDX-License-Identifier: GPL-3.0-or-later */
/* eslint @stylistic/semi: ["error", "never"] */
/* global self, crossOriginIsolated */
const arm = new URL(import.meta.url).searchParams.get('arm')
const repository = arm === 'B' ? 'candidate' : 'baseline'
const root = `/${repository}/ext/js/dictionary/`
try {
    /* eslint-disable no-unsanitized/method -- Only the two fixed checkout prefixes above can be selected. */
    const [{TermRecordOpfsStore}, {SyncImportIndexWriter}, {splitPersistedTermLookupIndex}, {buildTermLookupFilterFromBase}] = await Promise.all([
        import(root + 'term-record-opfs-store.js'),
        import(root + 'term-record-import-index-writer.js'),
        import(root + 'term-lookup-index.js'),
        import(root + 'term-lookup-route.js'),
    ])
    /* eslint-enable no-unsanitized/method */
    const file = new Uint8Array(await (await fetch('/fixture')).arrayBuffer())
    const inputs = []
    let cursor = 40
    let rows = 0
    while (cursor < file.byteLength) {
        const header = new DataView(file.buffer, file.byteOffset + cursor, 40)
        const firstId = header.getUint32(0, true)
        const count = header.getUint32(4, true)
        const payloadLength = header.getUint32(16, true)
        const format = header.getUint32(36, true)
        const fieldsStart = cursor + 40 + payloadLength
        const fieldsHeader = new DataView(file.buffer, file.byteOffset + fieldsStart, 16)
        if (format !== 2 || fieldsHeader.getUint32(0, true) !== 0x3246524d || fieldsHeader.getUint32(4, true) !== count) { throw new Error('Unexpected fixture fields') }
        const end = fieldsStart + 16 + fieldsHeader.getUint32(8, true) * 4 + count * 8
        if (end > file.byteLength) { throw new Error('Fixture truncation') }
        const chunk = file.slice(cursor, end)
        const payload = chunk.subarray(40, 40 + payloadLength)
        const preparedFilter = buildTermLookupFilterFromBase(splitPersistedTermLookupIndex(payload).base)
        if (preparedFilter === null) { throw new Error('Missing route filter') }
        inputs.push({firstId, count, chunk, payload, preparedFilter})
        rows += count
        cursor = end
    }
    if (cursor !== file.byteLength || rows !== 528299 || inputs.length !== 12) { throw new Error('Fixture totals mismatch') }
    const store = new TermRecordOpfsStore()
    const name = store._getShardSegmentFileName('JMdict [2026-11-22]', 'raw-block-v2:jmdict', 0)
    const state = store._createShardState(name, null, 0, 'raw-block-v2:jmdict')
    // No OPFS work occurs in this isolated cache-publication component. The
    // concrete production writer class supplies the same immutable owner.
    const writer = new SyncImportIndexWriter({write() { throw new Error('Unexpected writer use') }, truncate() {}, flush() {}, close() {}})
    const chunkMs = []
    const before = performance.now()
    for (let i = 0; i < inputs.length; ++i) {
        const {firstId, count, chunk, payload, preparedFilter} = inputs[i]
        // Conservative initial selection: preserve the first two copies. A
        // separate real-import diagnostic verifies the resolved-writer count.
        state.lookupIndexWritable = i < 2 ? null : writer
        const started = performance.now()
        store._recordExactLookupRouteChunk(state, firstId, count, chunk, payload, preparedFilter)
        chunkMs.push(performance.now() - started)
    }
    const elapsedMs = performance.now() - before
    const route = store._exactLookupRoute
    const retained = route.shards.get(state).chunks
    if (retained.length !== inputs.length) { throw new Error('Route count mismatch') }
    let copiedBytes = 0
    let adoptedBytes = 0
    for (let i = 0; i < inputs.length; ++i) {
        const source = inputs[i].chunk
        const actual = retained[i].bytes
        if (actual === null || actual.byteLength !== source.byteLength) { throw new Error('Cache size mismatch') }
        if (actual.buffer.byteLength !== actual.byteLength || actual.byteOffset !== 0) { throw new Error('Cache retains excess capacity') }
        if (actual === source) {
            adoptedBytes += source.byteLength
        } else {
            copiedBytes += source.byteLength
        }
        for (let j = 0; j < actual.byteLength; ++j) {
            if (actual[j] !== source[j]) { throw new Error('Cache byte mismatch') }
        }
        for (let j = 0; j < 40; ++j) {
            if (retained[i].header[j] !== source[j]) { throw new Error('Header mismatch') }
        }
        if (retained[i].filter !== inputs[i].preparedFilter) { throw new Error('Prepared filter not retained') }
    }
    const cachedBytes = inputs.reduce((sum, {chunk}) => sum + chunk.byteLength, 0)
    if (route.cachedBytes !== cachedBytes) { throw new Error('Cache accounting mismatch') }
    self.postMessage({ok: true,
        arm,
        elapsedMs,
        chunkMs,
        rows,
        chunks: inputs.length,
        copiedBytes,
        adoptedBytes,
        cachedBytes,
        routeBytes: route.bytes,
        firstChunkBytes: inputs[0].chunk.byteLength,
        userAgent: navigator.userAgent,
        crossOriginIsolated})
} catch (error) {
    self.postMessage({ok: false, message: String(error), stack: error.stack})
}
