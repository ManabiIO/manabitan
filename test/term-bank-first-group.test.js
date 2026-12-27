/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {afterEach, beforeEach, expect, test, vi} from 'vitest';
import {
    disposeParallelTermBankParser,
    parseTermBankWithWasmColumnChunksParallelCompressedLazy,
    parseTermBankWithWasmColumnChunksParallelLazy,
} from '../ext/js/dictionary/term-bank-wasm-parser.js';

/** @typedef {{type: string, id?: number, sourceBuffers?: ArrayBuffer[], sourceMetadata?: Array<{filename?: string}>}} WorkerRequest */
/** @typedef {{filenames: string[]}} PlannedChunk */

class PlanningWorker extends EventTarget {
    /** @param {WorkerRequest} request */
    postMessage(request) {
        queueMicrotask(() => {
            if (request.type === 'initialize') {
                this.dispatchEvent(new MessageEvent('message', {data: {type: 'ready'}}));
                return;
            }
            const data = {
                type: 'result',
                id: request.id,
                rowCount: request.sourceBuffers?.length ?? 0,
                resultSentEpochMs: Date.now(),
                chunk: {
                    rowCount: request.sourceBuffers?.length ?? 0,
                    filenames: request.sourceMetadata?.map(({filename}) => filename) ??
                    request.sourceBuffers?.map((buffer) => new TextDecoder().decode(buffer)),
                },
                profile: {chunkDispatchMs: 0},
            };
            this.dispatchEvent(new MessageEvent('message', {data}));
        });
    }

    terminate() {}
}

/**
 * @param {number} index
 * @returns {{bytes: Uint8Array, compressionMethod: 0, compressedSize: number, uncompressedSize: number, signature: number, filename: string}}
 */
function source(index) {
    return {
        bytes: new Uint8Array([91, 93]),
        compressionMethod: 0,
        compressedSize: 2,
        uncompressedSize: 2,
        signature: 223132457,
        filename: `term_bank_${index + 1}.json`,
    };
}

beforeEach(() => {
    vi.stubGlobal('navigator', {hardwareConcurrency: 4, deviceMemory: 8});
    vi.stubGlobal('Worker', PlanningWorker);
    vi.stubGlobal('fetch', async (/** @type {RequestInfo|URL} */ resource) => {
        const url = resource instanceof URL ? resource : new URL(String(resource));
        return new Response(await readFile(fileURLToPath(url)));
    });
});

afterEach(async () => {
    await disposeParallelTermBankParser();
    vi.unstubAllGlobals();
});

test.each([48, 60])('starts the ordered sink early and preserves later group boundaries: %s banks', async (sourceCount) => {
    /** @type {(value?: void|PromiseLike<void>) => void} */
    let releaseLaterSource = () => {};
    /** @type {Promise<void>} */
    const laterSource = new Promise((resolve) => { releaseLaterSource = resolve; });
    /** @type {(value?: void|PromiseLike<void>) => void} */
    let firstSinkReady = () => {};
    /** @type {Promise<void>} */
    const firstSink = new Promise((resolve) => { firstSinkReady = resolve; });
    /** @type {string[][]} */
    const groups = [];
    const loaders = Array.from({length: sourceCount}, (_, index) => async () => {
        if (index === 2) { await laterSource; }
        return source(index);
    });
    const run = parseTermBankWithWasmColumnChunksParallelCompressedLazy(
        loaders,
        new Array(sourceCount).fill(2),
        3,
        (chunk) => {
            groups.push(/** @type {PlannedChunk} */ (/** @type {unknown} */ (chunk)).filenames);
            firstSinkReady();
        },
        {emitContentSlab: true},
    );
    try {
        await Promise.race([firstSink, run]);
        const expectedFirstCount = sourceCount === 60 ? 2 : 1;
        expect(groups).toEqual([Array.from({length: expectedFirstCount}, (_, i) => `term_bank_${i + 1}.json`)]);
    } finally {
        releaseLaterSource();
    }
    await expect(run).resolves.toBe(true);
    const filenames = Array.from({length: sourceCount}, (_, index) => source(index).filename);
    const originalGroupSize = Math.ceil(sourceCount / 16);
    expect(groups).toHaveLength(17);
    expect(groups[0]).toHaveLength(sourceCount === 60 ? 2 : 1);
    expect(groups.every((group) => group.length > 0)).toBe(true);
    expect(Math.max(...groups.map((group) => group.length))).toBe(originalGroupSize);
    expect(groups.flat()).toEqual(filenames);
});

test('cancels before starting any source loader', async () => {
    const loader = vi.fn(async () => source(0));
    await expect(parseTermBankWithWasmColumnChunksParallelCompressedLazy(
        new Array(48).fill(loader),
        new Array(48).fill(2),
        3,
        () => { throw new Error('Cancelled import reached the sink'); },
        {emitContentSlab: true},
        () => true,
    )).rejects.toThrow(/cancelled/i);
    expect(loader).not.toHaveBeenCalled();
});

test('cancels after the first split chunk without publishing the remainder', async () => {
    let cancelled = false;
    /** @type {string[][]} */
    const groups = [];
    await expect(parseTermBankWithWasmColumnChunksParallelCompressedLazy(
        Array.from({length: 48}, (_, index) => async () => source(index)),
        new Array(48).fill(2),
        3,
        (chunk) => {
            groups.push(/** @type {PlannedChunk} */ (/** @type {unknown} */ (chunk)).filenames);
            cancelled = true;
        },
        {emitContentSlab: true},
        () => cancelled,
    )).rejects.toThrow(/cancelled/i);
    expect(groups).toEqual([['term_bank_1.json']]);
});

test.each([
    {sourceCount: 48, mediaHintFastScan: true, firstCount: 2, groupCount: 13},
    {sourceCount: 24, mediaHintFastScan: false, firstCount: 1, groupCount: 17},
    {sourceCount: 12, mediaHintFastScan: false, firstCount: 1, groupCount: 12},
])('splits multi-bank first groups and retains single-bank grouping: $sourceCount banks, media=$mediaHintFastScan', async ({sourceCount, mediaHintFastScan, firstCount, groupCount}) => {
    /** @type {string[][]} */
    const groups = [];
    await expect(parseTermBankWithWasmColumnChunksParallelCompressedLazy(
        Array.from({length: sourceCount}, (_, index) => async () => source(index)),
        new Array(sourceCount).fill(2),
        3,
        (chunk) => { groups.push(/** @type {PlannedChunk} */ (/** @type {unknown} */ (chunk)).filenames); },
        {emitContentSlab: true, mediaHintFastScan},
    )).resolves.toBe(true);
    expect(groups[0]).toHaveLength(firstCount);
    expect(groups).toHaveLength(groupCount);
    expect(groups.flat()).toEqual(Array.from({length: sourceCount}, (_, index) => source(index).filename));
});

test('preserves ordinary uncompressed source grouping', async () => {
    /** @type {string[][]} */
    const groups = [];
    await expect(parseTermBankWithWasmColumnChunksParallelLazy(
        Array.from({length: 48}, () => async () => new Uint8Array([91, 93])),
        new Array(48).fill(2),
        3,
        (chunk) => { groups.push(/** @type {PlannedChunk} */ (/** @type {unknown} */ (chunk)).filenames); },
        {emitContentSlab: true},
    )).resolves.toBe(true);
    expect(groups).toHaveLength(16);
    expect(groups.map((group) => group.length)).toEqual(new Array(16).fill(3));
});

test.each([
    {label: 'JMnedict-56', sourceCount: 56, totalMiB: 45, expectedGroups: 18},
    {label: 'JMnedict-67', sourceCount: 67, totalMiB: 45, expectedGroups: 22},
    {label: 'JMdict', sourceCount: 36, totalMiB: 155, expectedGroups: 10},
    {label: 'Jitendex', sourceCount: 216, totalMiB: 349, expectedGroups: 18},
])('aligns 2-core precompressed waves evenly with tail splitting: $label', async ({sourceCount, totalMiB, expectedGroups}) => {
    vi.stubGlobal('navigator', {hardwareConcurrency: 2, deviceMemory: 8});
    const perBankBytes = Math.floor((totalMiB * 1024 * 1024) / sourceCount);
    /** @type {string[][]} */
    const groups = [];
    await expect(parseTermBankWithWasmColumnChunksParallelCompressedLazy(
        Array.from({length: sourceCount}, (_, index) => async () => source(index)),
        new Array(sourceCount).fill(perBankBytes),
        3,
        (chunk) => { groups.push(/** @type {PlannedChunk} */ (/** @type {unknown} */ (chunk)).filenames); },
        {emitContentSlab: true, precompressTermContentBlocks: true},
    )).resolves.toBe(true);
    expect(groups).toHaveLength(expectedGroups);
    expect(groups.every((group) => group.length > 0)).toBe(true);
    expect(groups.flat()).toEqual(Array.from({length: sourceCount}, (_, index) => source(index).filename));
});
