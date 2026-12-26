/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {Buffer} from 'node:buffer';
import {mkdtemp, mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {Worker} from 'node:worker_threads';
import {afterAll, beforeAll, expect, test} from 'vitest';
import {bundleSourceZipMediaSliceWorker, bundleSourceZipMediaWorker, SOURCE_ZIP_MEDIA_WORKER_FILE} from '../dev/bundle-term-bank-parser-worker.js';

/** @typedef {import('../ext/js/dictionary/source-zip-media-pack.js').SourceMediaIndexPack} SourceMediaIndexPack */
/** @typedef {{type: 'payload-range', geometry: Omit<import('dictionary-importer').GenerationMediaDescriptor, 'dataBytes'>, offset: number, blob: Blob}|{type: 'result', value: {blob: Blob, plan: SourceMediaIndexPack['plan'], metrics: Omit<SourceMediaIndexPack, 'blob'|'plan'>}|null}} MediaMessage */
/** @typedef {{kind: 'message', value: MediaMessage}|{kind: 'complete', fetches: string[], listenerCalls: number, transferCount: number, transferredIndex: boolean, detached: boolean}} WorkerReply */
/** @typedef {Extract<WorkerReply, {kind: 'complete'}> & {messages: MediaMessage[]}} WorkerResult */

let directory = '';
let bundledUrl = '';
const sourceUrl = new URL('../ext/js/dictionary/source-zip-media-preparation-worker.js', import.meta.url).href;
const fixtureUrl = new URL('util/source-zip-media-worker-fixture.js', import.meta.url).href;

beforeAll(async () => {
    const extensionDirectory = fileURLToPath(new URL('../ext', import.meta.url));
    const bundle = await bundleSourceZipMediaWorker(extensionDirectory);
    expect(await bundleSourceZipMediaWorker(extensionDirectory)).toEqual(bundle);
    directory = await mkdtemp(join(tmpdir(), 'manabitan-media-worker-bundle-'));
    const extension = join(directory, 'ext');
    const path = join(extension, SOURCE_ZIP_MEDIA_WORKER_FILE);
    await mkdir(dirname(path), {recursive: true});
    await mkdir(join(extension, 'lib'));
    await writeFile(join(directory, 'package.json'), '{"type":"module"}');
    await writeFile(path, bundle);
    await writeFile(join(extension, 'lib/term-bank-parser.wasm'), await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url)));
    bundledUrl = pathToFileURL(await realpath(path)).href;
});

afterAll(async () => {
    if (directory !== '') { await rm(directory, {recursive: true, force: true}); }
});

/**
 * Execute the actual module entry with browser-style message delivery. The
 * sparse Blob is created inside the worker so its virtual range reader survives.
 * Results use real worker structured cloning and ArrayBuffer transfer.
 * @param {string} url
 * @param {string} mode
 * @returns {Promise<WorkerResult>}
 */
async function runWorker(url, mode) {
    const expectedWasm = new URL('../../lib/term-bank-parser.wasm', url).href;
    const bridge = `import {parentPort} from 'node:worker_threads';
        import {readFile} from 'node:fs/promises';
        import {createSourceZipMediaWorkerArchive} from ${JSON.stringify(fixtureUrl)};
        const target = new EventTarget();
        const fetches = [];
        let listenerCalls = 0;
        globalThis.fetch = async (input) => {
            const url = String(input);
            fetches.push(url);
            if (url !== ${JSON.stringify(expectedWasm)} || ${JSON.stringify(mode)} === 'wasm-load-failure') {
                throw new Error('Unexpected or unavailable worker WASM');
            }
            return new Response(await readFile(new URL(url)));
        };
        globalThis.self = {
            addEventListener: (type, callback, options) => target.addEventListener(type, (event) => {
                ++listenerCalls;
                callback(event);
            }, options),
            postMessage: (value, transfer = []) => {
                const transferredIndex = value.type === 'result' && value.value !== null &&
                    transfer.length === 1 && transfer[0] === value.value.plan.index.buffer;
                parentPort.postMessage({kind: 'message', value}, transfer);
                const detached = transfer.every((buffer) => buffer.byteLength === 0);
                if (value.type === 'result') {
                    queueMicrotask(() => parentPort.postMessage({kind: 'complete', fetches, listenerCalls,
                        transferCount: transfer.length, transferredIndex, detached}));
                }
            },
        };
        await import(${JSON.stringify(url)});
        const archive = createSourceZipMediaWorkerArchive(${JSON.stringify(mode)});
        target.dispatchEvent(new MessageEvent('message', {data: archive}));
        target.dispatchEvent(new MessageEvent('message', {data: null}));`;
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(bridge)}`));
    try {
        return await new Promise((resolve, reject) => {
            /** @type {MediaMessage[]} */
            const messages = [];
            const timer = setTimeout(() => reject(new Error('Source media worker timed out')), 15000);
            worker.once('error', (error) => {
                clearTimeout(timer);
                reject(error);
            });
            worker.on('message', (/** @type {WorkerReply} */ reply) => {
                if (reply.kind === 'message') {
                    messages.push(reply.value);
                } else {
                    clearTimeout(timer);
                    resolve({...reply, messages});
                }
            });
        });
    } finally {
        await worker.terminate();
    }
}

/**
 * Compare all emitted bytes and stable metrics; clock durations are not part
 * of the worker protocol's content semantics.
 * @param {MediaMessage[]} messages
 * @returns {Promise<{messages: unknown[], bytes: Uint8Array[]}>}
 */
async function snapshot(messages) {
    const values = [];
    /** @type {Uint8Array[]} */
    const bytes = [];
    /**
     * @param {Blob} blob
     * @returns {Promise<{slot: number, size: number, type: string}>}
     */
    const snapshotBlob = async (blob) => {
        const slot = bytes.length;
        bytes.push(new Uint8Array(await blob.arrayBuffer()));
        return {slot, size: blob.size, type: blob.type};
    };
    for (const message of messages) {
        if (message.type === 'payload-range') {
            values.push({...message, blob: await snapshotBlob(message.blob)});
        } else if (message.value === null) {
            values.push(message);
        } else {
            const {readMs: _readMs, validationMs: _validationMs, ...metrics} = message.value.metrics;
            const {index, ...descriptor} = message.value.plan;
            const slot = bytes.length;
            bytes.push(index);
            const plan = {...descriptor, index: {slot, length: index.length}};
            values.push({...message, value: {...message.value, plan, metrics, blob: await snapshotBlob(message.value.blob)}});
        }
    }
    return {messages: values, bytes};
}

test('packaged lightweight media slice worker is deterministic and compact', async () => {
    const extensionDirectory = fileURLToPath(new URL('../ext', import.meta.url));
    const sliceBundle = await bundleSourceZipMediaSliceWorker(extensionDirectory);
    const sliceBundleAgain = await bundleSourceZipMediaSliceWorker(extensionDirectory);
    const prepBundle = await bundleSourceZipMediaWorker(extensionDirectory);
    expect(sliceBundleAgain).toEqual(sliceBundle);
    expect(sliceBundle.byteLength).toBeGreaterThan(0);
    expect(sliceBundle.byteLength).toBeLessThan(128 * 1024);
    expect(prepBundle.byteLength).toBeLessThan(360 * 1024);
    const sliceText = Buffer.from(sliceBundle).toString('utf8');
    expect(sliceText).not.toContain('DictionaryGenerationMediaStore');
    expect(sliceText).not.toContain('parse_term_bank');
});

test.each([
    'valid',
    'non-blob',
    'small-archive',
    'directory',
    'namespace',
    'local-header',
    'crc',
    'wasm-load-failure',
])('packaged media worker preserves source messages and bytes for %s', async (mode) => {
    const source = await runWorker(sourceUrl, mode);
    const bundled = await runWorker(bundledUrl, mode);
    const sourceSnapshot = await snapshot(source.messages);
    const bundledSnapshot = await snapshot(bundled.messages);
    expect(bundledSnapshot.messages).toEqual(sourceSnapshot.messages);
    expect(bundledSnapshot.bytes).toHaveLength(sourceSnapshot.bytes.length);
    for (let i = 0; i < sourceSnapshot.bytes.length; ++i) {
        expect(bundledSnapshot.bytes[i].byteLength).toBe(sourceSnapshot.bytes[i].byteLength);
        expect(Buffer.compare(bundledSnapshot.bytes[i], sourceSnapshot.bytes[i])).toBe(0);
    }
    for (const {url, result: value} of [{url: sourceUrl, result: source}, {url: bundledUrl, result: bundled}]) {
        expect(value.listenerCalls).toBe(1);
        expect(value.detached).toBe(true);
        expect(value.messages.filter((message) => message.type === 'result')).toHaveLength(1);
        expect(value.fetches).toEqual(source.fetches.length === 0 ? [] : [new URL('../../lib/term-bank-parser.wasm', url).href]);
    }
    const result = bundled.messages.at(-1);
    if (result?.type !== 'result') { throw new Error('Missing worker result'); }
    if (mode === 'valid') {
        expect(bundled.fetches).toHaveLength(1);
        expect(bundled.messages.map((message) => message.type)).toEqual(['payload-range', 'result']);
        expect(result.value?.plan.descriptor).toMatchObject({count: 8192, prefix: 'img/cc', suffix: '.webp'});
        expect(result.value?.metrics.uncompressedBytes).toBe(8192 * 512);
        expect(bundled.transferCount).toBe(1);
        expect(bundled.transferredIndex).toBe(true);
    } else {
        expect(result.value).toBeNull();
        expect(bundled.transferCount).toBe(0);
        expect(bundled.transferredIndex).toBe(false);
    }
}, 30000);
