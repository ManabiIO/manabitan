/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
import {readFile} from 'node:fs/promises';
import {TextReader, Uint8ArrayWriter, ZipWriter} from '@zip.js/zip.js';
import {afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';
import {DictionaryImporter} from '../ext/js/dictionary/dictionary-importer.js';
import {
    cancelPrestartedParallelTermBankRun,
    consumeLastParallelParserSkipReason,
    consumeLastTermBankWasmParseProfile,
    disposeParallelTermBankParser,
    parseTermBankWithWasmColumnChunksParallelCompressedLazy,
    parseTermBankWithWasmColumnChunksParallelLazy,
    prestartParallelTermBankCompressedLazy,
    prewarmParallelTermBankParser,
    registerFinalParallelTermBankSourceRun,
    setTermBankWasmModule,
} from '../ext/js/dictionary/term-bank-wasm-parser.js';
import {DictionaryImporterMediaLoader} from './mocks/dictionary-importer-media-loader.js';

/** @typedef {Parameters<typeof parseTermBankWithWasmColumnChunksParallelLazy>[3]} ChunkSink */
/** @typedef {{worker: ControlledWorker, id: number, completed: boolean}} Job */

/** @returns {{promise: Promise<void>, resolve: () => void}} */
function gate() {
    let resolve = () => {};
    const promise = new Promise(/** @param {(value?: void) => void} done */ (done) => { resolve = done; });
    return {promise, resolve};
}

/** @type {ControlledWorker[]} */
let workers = [];
/** @type {Job[]} */
let jobs = [];
let autoComplete = true;
let borrowed = false;

class ControlledWorker {
    constructor() {
        /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
        this.listeners = new Map();
        this.terminateCount = 0;
        this.retired = gate();
        workers.push(this);
    }

    /**
     * @param {string} type
     * @param {(event: MessageEvent<unknown>) => void} listener
     */
    addEventListener(type, listener) {
        const listeners = this.listeners.get(type) ?? new Set();
        listeners.add(listener);
        this.listeners.set(type, listeners);
    }

    /**
     * @param {string} type
     * @param {(event: MessageEvent<unknown>) => void} listener
     */
    removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
    }

    /** @param {{type: string, id?: number, options?: object}} message */
    postMessage(message) {
        expect(this.terminateCount).toBe(0);
        if (message.type === 'initialize') {
            queueMicrotask(() => this.emit({type: 'ready'}));
            return;
        }
        expect(message.type).toBe('parse');
        if (typeof message.id !== 'number') { throw new Error('Missing parser job id'); }
        // Retirement is a host lease decision, not a worker option.
        expect(message.options).not.toHaveProperty('finalSourceRun');
        const job = {worker: this, id: message.id, completed: false};
        jobs.push(job);
        if (autoComplete) { queueMicrotask(() => complete(job)); }
    }

    /** @param {unknown} data */
    emit(data) {
        for (const listener of this.listeners.get('message') ?? []) {
            listener(new MessageEvent('message', {data}));
        }
    }

    terminate() {
        ++this.terminateCount;
        this.retired.resolve();
    }
}

/** @param {Job} job */
function complete(job) {
    if (job.completed) { return; }
    job.completed = true;
    const contentBytesBuffer = borrowed ? new Uint8Array(new SharedArrayBuffer(3)) : new Uint8Array(3);
    contentBytesBuffer.set([job.id, 17, 29]);
    job.worker.emit({
        type: 'result',
        id: job.id,
        rowCount: 1,
        resultSentEpochMs: Date.now(),
        borrowsWorkerMemory: borrowed,
        ownsContentBytes: !borrowed,
        chunk: {rowCount: 1, contentBytesBuffer},
        profile: {rowCount: 1, chunkDispatchMs: 0},
    });
}

/**
 * @param {number} id
 * @returns {Job}
 */
function jobFor(id) {
    const job = jobs.find((value) => value.id === id);
    if (typeof job === 'undefined') { throw new Error(`Missing parser job ${id}`); }
    return job;
}

/** Completes outstanding work so a failed assertion cannot strand pool disposal. */
function finishJobs() {
    autoComplete = true;
    for (const job of jobs) { complete(job); }
}

/**
 * @param {number} [count]
 * @returns {{files: Array<{filename: string}>, loaders: Array<() => Promise<Uint8Array>>, estimatedByteLengths: number[]}}
 */
function sourcePlan(count = 4) {
    const files = Array.from({length: count}, (_, index) => ({filename: `term_bank_${index + 1}.json`}));
    return {
        files,
        loaders: files.map(() => async () => new TextEncoder().encode('[]')),
        estimatedByteLengths: files.map(() => 2),
    };
}

/**
 * @param {ReturnType<typeof sourcePlan>} plan
 * @param {ChunkSink} [sink]
 * @param {() => boolean} [shouldCancel]
 * @returns {Promise<boolean>}
 */
async function parse(plan, sink = () => {}, shouldCancel = () => false) {
    return await parseTermBankWithWasmColumnChunksParallelLazy(plan.loaders, plan.estimatedByteLengths, 3, sink, {emitContentSlab: true}, shouldCancel);
}

beforeAll(async () => {
    setTermBankWasmModule(await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))));
});

beforeEach(() => {
    workers = [];
    jobs = [];
    autoComplete = true;
    borrowed = false;
    vi.stubGlobal('navigator', {hardwareConcurrency: 4, deviceMemory: 8});
    vi.stubGlobal('Worker', ControlledWorker);
});

afterEach(async () => {
    await disposeParallelTermBankParser();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('final import source worker retirement', () => {
    test('retires each owned-result worker independently and declines reentrant reuse without waiting for the sink', async () => {
        const plan = sourcePlan();
        registerFinalParallelTermBankSourceRun(plan, plan.files, 0);
        autoComplete = false;
        const sinkEntered = gate();
        const sinkRelease = gate();
        /** @type {number[][]} */
        const content = [];
        const pending = parse(plan, async (chunk, progress) => {
            content.push([...chunk.contentBytesBuffer ?? []]);
            if (progress.chunkIndex !== 1) { return; }
            expect(await prewarmParallelTermBankParser()).toBe(false);
            expect(await parse(sourcePlan())).toBe(false);
            expect(consumeLastParallelParserSkipReason()).toBe('parser-busy');
            sinkEntered.resolve();
            await sinkRelease.promise;
        });
        try {
            await vi.waitFor(() => expect(jobs).toHaveLength(4));
            const firstRetired = jobFor(4).worker;
            const stalePrewarm = prewarmParallelTermBankParser();
            complete(jobFor(4));
            await firstRetired.retired.promise;
            expect(await stalePrewarm).toBe(false);
            expect(jobFor(1).worker.terminateCount).toBe(0);
            expect(jobFor(2).worker.terminateCount).toBe(0);
            expect(jobFor(3).worker.terminateCount).toBe(0);
            complete(jobFor(2));
            await jobFor(2).worker.retired.promise;
            complete(jobFor(3));
            await jobFor(3).worker.retired.promise;
            expect(jobFor(1).worker.terminateCount).toBe(0);
            complete(jobFor(1));
            await sinkEntered.promise;
            expect(workers.map((worker) => worker.terminateCount)).toEqual([1, 1, 1, 1]);
            expect(workers).toHaveLength(4);
            sinkRelease.resolve();
            expect(await pending).toBe(true);
            expect(consumeLastTermBankWasmParseProfile()?.parallelRetiredWorkerCount).toBe(4);
            expect(content).toEqual([[1, 17, 29], [2, 17, 29], [3, 17, 29], [4, 17, 29]]);
            expect(workers.map((worker) => worker.terminateCount)).toEqual([1, 1, 1, 1]);
            expect(await prewarmParallelTermBankParser()).toBe(true);
            expect(workers).toHaveLength(8);
            expect(workers.slice(4).every((worker) => worker.terminateCount === 0)).toBe(true);
        } finally {
            finishJobs();
            sinkRelease.resolve();
            await pending.catch(() => {});
        }
    });

    test('keeps borrowed results alive until their consume lease settles, including an early final-sink release', async () => {
        borrowed = true;
        const plan = sourcePlan();
        registerFinalParallelTermBankSourceRun(plan, plan.files, 0);
        const firstEntered = gate();
        const firstRelease = gate();
        const finalEntered = gate();
        const finalRelease = gate();
        const allowFinalConsume = gate();
        const pending = parse(plan, async (chunk, progress) => {
            if (progress.chunkIndex === 1) {
                chunk.releaseBorrowedContent?.();
                firstEntered.resolve();
                await firstRelease.promise;
            }
            if (progress.chunkIndex !== 4) { return; }
            finalEntered.resolve();
            await allowFinalConsume.promise;
            expect([...chunk.contentBytesBuffer ?? []]).toEqual([4, 17, 29]);
            chunk.releaseBorrowedContent?.();
            chunk.releaseBorrowedContent?.();
            await finalRelease.promise;
        });
        try {
            await firstEntered.promise;
            await vi.waitFor(() => expect(jobs).toHaveLength(4));
            // Only job 4 still holds an unreleased borrowed lease; job 1 already called releaseBorrowedContent().
            expect(jobFor(4).worker.terminateCount).toBe(0);
            firstRelease.resolve();
            await finalEntered.promise;
            const finalWorker = jobFor(4).worker;
            expect(finalWorker.terminateCount).toBe(0);
            await Promise.all(workers.filter((worker) => worker !== finalWorker).map((worker) => worker.retired.promise));
            allowFinalConsume.resolve();
            await finalWorker.retired.promise;
            expect(workers.map((worker) => worker.terminateCount)).toEqual([1, 1, 1, 1]);
            expect(await prewarmParallelTermBankParser()).toBe(false);
            finalRelease.resolve();
            expect(await pending).toBe(true);
            expect(workers.map((worker) => worker.terminateCount)).toEqual([1, 1, 1, 1]);
        } finally {
            firstRelease.resolve();
            allowFinalConsume.resolve();
            finalRelease.resolve();
            finishJobs();
            await pending.catch(() => {});
        }
    });

    test.each(['cancel', 'sink failure'])('joins borrowed leases and invalidates the pool after %s', async (mode) => {
        borrowed = true;
        const plan = sourcePlan();
        registerFinalParallelTermBankSourceRun(plan, plan.files, 0);
        const entered = gate();
        const release = gate();
        let cancelled = false;
        const failure = new Error('Sink persistence failed');
        const pending = parse(plan, async () => {
            entered.resolve();
            await release.promise;
            if (mode === 'sink failure') { throw failure; }
        }, () => cancelled);
        try {
            await entered.promise;
            expect(workers.every((worker) => worker.terminateCount === 0)).toBe(true);
            if (mode === 'cancel') { cancelled = true; }
            const rejected = mode === 'cancel' ?
                expect(pending).rejects.toMatchObject({name: 'AbortError'}) :
                expect(pending).rejects.toMatchObject({name: failure.name, message: failure.message});
            release.resolve();
            await rejected;
            expect(workers.every((worker) => worker.terminateCount > 0)).toBe(true);
            expect(await prewarmParallelTermBankParser()).toBe(true);
            expect(workers).toHaveLength(8);
            expect(workers.slice(4).every((worker) => worker.terminateCount === 0)).toBe(true);
        } finally {
            release.resolve();
            finishJobs();
            await pending.catch(() => {});
        }
    });

    test('discards a retired pool when cancellation arrives in the final owned sink', async () => {
        const plan = sourcePlan();
        registerFinalParallelTermBankSourceRun(plan, plan.files, 0);
        const entered = gate();
        const release = gate();
        let cancelled = false;
        const pending = parse(plan, async (_chunk, progress) => {
            if (progress.chunkIndex !== 4) { return; }
            entered.resolve();
            await release.promise;
        }, () => cancelled);
        try {
            await entered.promise;
            await Promise.all(workers.map((worker) => worker.retired.promise));
            cancelled = true;
            const rejected = expect(pending).rejects.toMatchObject({name: 'AbortError'});
            release.resolve();
            await rejected;
            expect(workers.map((worker) => worker.terminateCount)).toEqual([1, 1, 1, 1]);
            expect(await parse(sourcePlan())).toBe(true);
            expect(workers).toHaveLength(8);
            expect(workers.slice(4).every((worker) => worker.terminateCount === 0)).toBe(true);
        } finally {
            release.resolve();
            finishJobs();
            await pending.catch(() => {});
        }
    });

    test('preserves the ordinary direct parser warm pool and consumes final-source permission only once', async () => {
        const plan = sourcePlan();
        expect(await parse(plan)).toBe(true);
        expect(consumeLastTermBankWasmParseProfile()?.parallelRetiredWorkerCount).toBe(0);
        expect(await parse(sourcePlan())).toBe(true);
        expect(await prewarmParallelTermBankParser()).toBe(true);
        expect(workers).toHaveLength(4);
        expect(workers.every((worker) => worker.terminateCount === 0)).toBe(true);
        registerFinalParallelTermBankSourceRun(plan, plan.files, 0);
        expect(await parse(plan)).toBe(true);
        expect(workers.every((worker) => worker.terminateCount === 1)).toBe(true);
        expect(await parse(plan)).toBe(true);
        expect(workers).toHaveLength(8);
        expect(workers.slice(4).every((worker) => worker.terminateCount === 0)).toBe(true);
    });

    test.each(['partial tail', 'different files', 'copied loaders', 'changed loader', 'copied sizes', 'changed size'])('declines an unproven %s source plan', async (mode) => {
        const plan = sourcePlan();
        let files = plan.files;
        if (mode === 'partial tail') {
            files = [...plan.files, {filename: 'later.json'}];
        } else if (mode === 'different files') {
            files = plan.files.map((file) => ({...file}));
        }
        registerFinalParallelTermBankSourceRun(plan, files, 0);
        if (mode === 'copied loaders') { plan.loaders = [...plan.loaders]; }
        if (mode === 'changed loader') { plan.loaders[0] = async () => new TextEncoder().encode('[]'); }
        if (mode === 'copied sizes') { plan.estimatedByteLengths = [...plan.estimatedByteLengths]; }
        if (mode === 'changed size') { ++plan.estimatedByteLengths[0]; }
        expect(await parse(plan)).toBe(true);
        expect(workers).toHaveLength(4);
        expect(workers.every((worker) => worker.terminateCount === 0)).toBe(true);
    });

    test.each([
        {count: 48, media: false, groups: 12},
        {count: 47, media: false, groups: 8},
        {count: 48, media: true, groups: 8},
    ])('groups $count small banks into $groups chunks with media=$media', async ({count, media, groups}) => {
        const loads = new Uint8Array(count);
        const loaders = Array.from({length: count}, (_, index) => async () => {
            ++loads[index];
            return {
                filename: `term_bank_${index + 1}.json`,
                bytes: new Uint8Array([0x5b, 0x5d]),
                compressionMethod: /** @type {const} */ (0),
                compressedSize: 2,
                uncompressedSize: 2,
                signature: 0,
            };
        });
        /** @type {number[]} */
        const received = [];
        expect(await parseTermBankWithWasmColumnChunksParallelCompressedLazy(
            loaders,
            loaders.map(() => 768 * 1024),
            3,
            (_chunk, progress) => { received.push(progress.chunkIndex); },
            {emitContentSlab: true, precompressTermContentBlocks: true, mediaHintFastScan: media},
        )).toBe(true);
        expect(workers).toHaveLength(4);
        expect(jobs).toHaveLength(groups);
        expect(received).toEqual(Array.from({length: groups}, (_, i) => i + 1));
        expect(loads.every((n) => n === 1)).toBe(true);
    });

    test('caps prestart lead groups to double-buffer depth until finishWithSink attaches', async () => {
        const count = 12;
        let activated = 0;
        const loaders = Array.from({length: count}, (_, index) => async () => {
            ++activated;
            return {
                filename: `term_bank_${index + 1}.json`,
                bytes: new Uint8Array([0x5b, 0x5d]),
                compressionMethod: /** @type {0} */ (0),
                compressedSize: 2,
                uncompressedSize: 2,
                signature: 0,
            };
        });
        const sizes = Array.from({length: count}, () => 16 * 1024 * 1024);
        const options = {emitContentSlab: true, precompressTermContentBlocks: true};
        expect(prestartParallelTermBankCompressedLazy(loaders, sizes, 3, options, () => false, false)).toBe(true);
        try {
            // 4 workers * 2 double-buffered lead groups = 8; stays capped below full lead (12) before sink attaches.
            await vi.waitFor(() => expect(jobs).toHaveLength(8));
            await vi.waitFor(() => expect(jobs.every((job) => job.completed)).toBe(true));
            await new Promise((resolve) => { setTimeout(resolve, 10); });
            expect(activated).toBe(8);
            expect(jobs).toHaveLength(8);

            let received = 0;
            expect(await parseTermBankWithWasmColumnChunksParallelCompressedLazy(
                loaders,
                sizes,
                3,
                () => { ++received; },
                options,
            )).toBe(true);
            expect(activated).toBe(count);
            expect(jobs).toHaveLength(count);
            expect(received).toBe(count);
        } finally {
            await cancelPrestartedParallelTermBankRun(loaders);
        }
    });
});

/**
 * @param {number} count
 * @returns {Promise<ArrayBuffer>}
 */
async function sourceArchive(count) {
    const writer = new ZipWriter(new Uint8ArrayWriter(), {level: 0});
    const options = {useWebWorkers: false};
    await writer.add('index.json', new TextReader(JSON.stringify({title: 'Worker retirement', revision: '1', format: 3})), options);
    for (let i = 0; i < count; ++i) {
        await writer.add(`term_bank_${i + 1}.json`, new TextReader('[]'), options);
    }
    return Uint8Array.from(await writer.close()).buffer;
}

/** @returns {{isPrepared: () => boolean, setImportOptimizationFlags: () => void, setTermEntryContentDedupEnabled: () => void, setImportDebugLogging: () => void, dictionaryExists: () => Promise<boolean>, addWithResult: () => Promise<number>, startBulkImport: () => Promise<string>, finishBulkImport: () => Promise<object>, abortBulkImport: () => Promise<void>, deleteDictionaryImportPlaceholder: () => Promise<void>, getLastBulkAddTermsMetrics: () => null, queuePendingTermContentImportWrites: () => Promise<void>, bulkAdd: () => Promise<void>}} */
function importDatabase() {
    return {
        isPrepared: () => true,
        setImportOptimizationFlags() {},
        setTermEntryContentDedupEnabled() {},
        setImportDebugLogging() {},
        dictionaryExists: async () => false,
        addWithResult: async () => 1,
        startBulkImport: async () => 'worker-retirement-session',
        finishBulkImport: async () => ({}),
        abortBulkImport: async () => {},
        deleteDictionaryImportPlaceholder: async () => {},
        getLastBulkAddTermsMetrics: () => null,
        queuePendingTermContentImportWrites: async () => {},
        bulkAdd: async () => {},
    };
}

test.each([{count: 4, memory: 8, expected: [4]}, {count: 84, memory: 4, expected: [0, 2]}])(
    'the actual importer authorizes only its final source plan ($count files, $memory GiB)',
    async ({count, memory, expected}) => {
        vi.stubGlobal('navigator', {hardwareConcurrency: 4, deviceMemory: memory});
        const importer = new DictionaryImporter(new DictionaryImporterMediaLoader());
        /** @type {number[]} */
        const retiredCounts = [];
        vi.spyOn(importer, '_readTermBankFileFast').mockImplementation(async (...args) => {
            const preloaded = args[8];
            if (
                typeof preloaded !== 'object' || preloaded === null || !('loaders' in preloaded) ||
                preloaded.compressed !== true
            ) { throw new Error('Expected a compressed lazy source plan'); }
            expect(await parseTermBankWithWasmColumnChunksParallelCompressedLazy(
                /** @type {Array<() => Promise<import('../ext/js/dictionary/term-bank-wasm-parser.js').CompressedTermBankSource>>} */ (preloaded.loaders),
                preloaded.estimatedByteLengths,
                3,
                () => {},
                {emitContentSlab: true},
            )).toBe(true);
            retiredCounts.push(workers.filter((worker) => worker.terminateCount > 0).length);
            return {termList: [], requirements: null};
        });
        const result = await importer.importDictionary(
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (importDatabase())),
            await sourceArchive(count),
            /** @type {import('dictionary-importer').ImportDetails} */ ({zipUseWebWorkers: false}),
        );
        expect(result.errors).toEqual([]);
        expect(retiredCounts).toEqual(expected);
        expect(workers.every((worker) => worker.terminateCount === 1)).toBe(true);
    },
);
