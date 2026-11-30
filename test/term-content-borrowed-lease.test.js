/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {describe, expect, test, vi} from 'vitest';
import {peekBorrowedTermContent, registerBorrowedTermContent, takeBorrowedTermContent} from '../ext/js/dictionary/term-content-borrowed-lease.js';

describe('ordered parser content lease witnesses', () => {
    test('requires an internal registration and matches the exact view and release identity', () => {
        const source = new Uint8Array(new SharedArrayBuffer(16), 3, 8);
        const release = vi.fn();
        expect(peekBorrowedTermContent(source, release)).toBe(false);
        expect(takeBorrowedTermContent(source, release)).toBe(false);
        const revoke = registerBorrowedTermContent(source, release);
        expect(peekBorrowedTermContent(source, release)).toBe(true);
        expect(peekBorrowedTermContent(source.subarray(0), release)).toBe(false);
        expect(peekBorrowedTermContent(new Uint8Array(source.buffer, 3, 8), release)).toBe(false);
        expect(peekBorrowedTermContent(source, () => release())).toBe(false);
        expect(peekBorrowedTermContent(source, void 0)).toBe(false);
        expect(release).not.toHaveBeenCalled();
        revoke();
        expect(peekBorrowedTermContent(source, release)).toBe(false);
        expect(takeBorrowedTermContent(source, release)).toBe(false);
        expect(release).not.toHaveBeenCalled();
    });

    test('peeks without consuming and claims once without releasing source memory', () => {
        const source = new Uint8Array(new SharedArrayBuffer(8));
        const release = vi.fn();
        const revoke = registerBorrowedTermContent(source, release);
        expect(peekBorrowedTermContent(source, release)).toBe(true);
        expect(peekBorrowedTermContent(source, release)).toBe(true);
        expect(takeBorrowedTermContent(source, release)).toBe(true);
        expect(peekBorrowedTermContent(source, release)).toBe(false);
        expect(takeBorrowedTermContent(source, release)).toBe(false);
        revoke();
        revoke();
        expect(release).not.toHaveBeenCalled();
    });

    test.each([false, true])('a stale revoker cannot remove a replacement registration (reused callback: %s)', (reuse) => {
        const source = new Uint8Array(new SharedArrayBuffer(8));
        const firstRelease = vi.fn();
        const secondRelease = reuse ? firstRelease : vi.fn();
        const firstRevoke = registerBorrowedTermContent(source, firstRelease);
        const secondRevoke = registerBorrowedTermContent(source, secondRelease);
        firstRevoke();
        expect(peekBorrowedTermContent(source, secondRelease)).toBe(true);
        if (!reuse) { expect(takeBorrowedTermContent(source, firstRelease)).toBe(false); }
        secondRevoke();
        expect(takeBorrowedTermContent(source, secondRelease)).toBe(false);
        expect(firstRelease).not.toHaveBeenCalled();
        expect(secondRelease).not.toHaveBeenCalled();
    });

    test('never registers private buffers, empty views, or invalid callbacks', () => {
        const release = vi.fn();
        for (const source of [undefined, new Uint8Array(0), Uint8Array.of(1), new Uint8Array(new SharedArrayBuffer(0))]) {
            const revoke = registerBorrowedTermContent(source, release);
            expect(peekBorrowedTermContent(source, release)).toBe(false);
            expect(takeBorrowedTermContent(source, release)).toBe(false);
            revoke();
        }
        const source = new Uint8Array(new SharedArrayBuffer(8));
        for (const invalid of [undefined, null, 1, {}, true]) {
            const revoke = registerBorrowedTermContent(source, invalid);
            expect(peekBorrowedTermContent(source, invalid)).toBe(false);
            expect(takeBorrowedTermContent(source, invalid)).toBe(false);
            revoke();
        }
        expect(release).not.toHaveBeenCalled();
    });
});
