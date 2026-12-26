/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {describe, expect, test, vi} from 'vitest';

/** @typedef {import('../ext/js/dictionary/source-zip-media-slice-validator.js').PackedSourceZipMediaSliceRequest} PackedSourceZipMediaSliceRequest */

/**
 * @returns {PackedSourceZipMediaSliceRequest}
 */
function makeDummyRequest() {
    return {
        archive: new Blob([]),
        rangeStart: 0,
        earlySpanEnd: 0,
        maxSpan: 0,
        isArchiveTail: false,
        offsets: new Float64Array(0),
        compressedSizes: new Uint32Array(0),
        uncompressedSizes: new Uint32Array(0),
        compressionMethods: new Uint8Array(0),
        signatures: new Uint32Array(0),
        rawFilenamesData: new Uint8Array(0),
        rawFilenameOffsets: new Uint32Array([0]),
    };
}

describe('source-zip-media-slice-worker pool serialization', () => {
    test('serializes concurrent run-unit messages on one helper worker', async () => {
        const originalSelf = Reflect.get(globalThis, 'self');
        let inFlight = 0;
        let maxInFlight = 0;
        /** @type {Array<() => void>} */
        const gates = [];
        /** @type {number[]} */
        const order = [];
        /** @type {Array<{type?: string, unitId?: number}>} */
        const messages = [];
        /** @type {((event: MessageEvent<unknown>) => void)|null} */
        let onWorkerMessage = null;

        vi.doMock('../ext/js/dictionary/source-zip-media-slice-validator.js', () => ({
            validatePackedSourceZipMediaSlice: async () => {
                const index = order.length + 1;
                ++inFlight;
                maxInFlight = Math.max(maxInFlight, inFlight);
                order.push(index);
                await new Promise((resolve) => {
                    gates.push(() => { resolve(void 0); });
                });
                --inFlight;
                return null;
            },
        }));
        vi.doMock('../ext/js/dictionary/zip-media-wasm-validator.js', () => ({
            preinstantiateMediaWasm: () => {},
            setMediaWasmModule: () => {},
        }));

        let closed = false;
        const fakeSelf = {
            addEventListener: (/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ cb) => {
                if (type === 'message') { onWorkerMessage = cb; }
            },
            close: () => { closed = true; },
        };
        Reflect.set(globalThis, 'self', fakeSelf);
        vi.resetModules();
        try {
            await import('../ext/js/dictionary/source-zip-media-slice-worker.js');
            const dispatchWorkerMessage = /** @type {((event: MessageEvent<unknown>) => void)|null} */ (onWorkerMessage);
            expect(dispatchWorkerMessage).not.toBeNull();
            const ch = new globalThis.MessageChannel();
            const completed = new Promise((resolve) => {
                ch.port1.onmessage = (event) => {
                    const msg = /** @type {{type?: string, unitId?: number}} */ (event.data);
                    messages.push(msg);
                    if (messages.filter((m) => m.type === 'unit-result').length === 2) {
                        resolve(void 0);
                    }
                };
            });
            ch.port1.start();
            dispatchWorkerMessage?.(/** @type {MessageEvent<unknown>} */ ({data: {type: 'validate-slice-pool', port: ch.port2}}));
            ch.port1.postMessage({type: 'run-unit', unitId: 1, request: makeDummyRequest()});
            ch.port1.postMessage({type: 'run-unit', unitId: 2, request: makeDummyRequest()});

            await vi.waitFor(() => {
                expect(gates.length).toBe(1);
            });
            expect(inFlight).toBe(1);
            expect(maxInFlight).toBe(1);
            gates[0]();

            await vi.waitFor(() => {
                expect(gates.length).toBe(2);
            });
            expect(maxInFlight).toBe(1);
            gates[1]();

            await completed;
            expect(order).toEqual([1, 2]);
            expect(messages.filter((m) => m.type === 'unit-result').map((m) => m.unitId)).toEqual([1, 2]);
            ch.port1.postMessage({type: 'shutdown'});
            await vi.waitFor(() => {
                expect(closed).toBe(true);
            });
            ch.port1.close();
        } finally {
            vi.doUnmock('../ext/js/dictionary/source-zip-media-slice-validator.js');
            vi.doUnmock('../ext/js/dictionary/zip-media-wasm-validator.js');
            Reflect.set(globalThis, 'self', originalSelf);
            vi.resetModules();
        }
    });
});
