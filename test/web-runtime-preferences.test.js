/* SPDX-License-Identifier: GPL-3.0-or-later */
import {describe, expect, test} from 'vitest';
import {encodePreferences, MAX_PREFERENCE_BYTES, preferencesAfterDeletion, reconcilePreferences, validatePreferences} from '../ext/web/preferences.js';

/** @type {import('../ext/web/protocol.js').Preferences} */
const configured = {version: 1, disabled: ['Jitendex', 'Other'], defaultChoice: 'installed', defaultTitle: 'Jitendex'};

describe('web dictionary preference persistence', () => {
    test('successful default deletion clears its disabled tombstone without mutating the snapshot', () => {
        const updated = preferencesAfterDeletion(configured, 'Jitendex');
        expect(updated).toEqual({version: 1, disabled: ['Other'], defaultChoice: 'deleted', defaultTitle: 'Jitendex'});
        expect(configured.disabled).toEqual(['Jitendex', 'Other']);
        expect(configured.defaultChoice).toBe('installed');
    });

    test('deleting an old default does not override a deliberate declined choice', () => {
        const declined = {...configured, defaultChoice: /** @type {const} */ ('declined')};
        expect(preferencesAfterDeletion(declined, 'Jitendex')).toEqual({
            ...declined,
            disabled: ['Other'],
        });
    });

    test('unrelated deletion preserves default choice and skips unnecessary writes', () => {
        expect(preferencesAfterDeletion(configured, 'Unknown')).toBe(configured);
        expect(preferencesAfterDeletion(configured, 'Other')).toEqual({
            ...configured,
            disabled: ['Jitendex'],
        });
    });

    test('status recovers a deleted default after a crash but never undoes user decline', () => {
        expect(reconcilePreferences(configured, new Set(['Other']))).toEqual({
            ...configured,
            disabled: ['Other'],
            defaultChoice: 'deleted',
        });
        expect(reconcilePreferences(configured, new Set(['Jitendex', 'Other']))).toBe(configured);
        /** @type {import('../ext/web/protocol.js').Preferences} */
        const declined = {...configured, defaultChoice: 'declined'};
        expect(reconcilePreferences(declined, new Set(['Other']))).toEqual({
            ...declined,
            disabled: ['Other'],
        });
        expect(reconcilePreferences(declined, new Set(['Jitendex', 'Other']))).toBe(declined);
    });
});

describe('web dictionary preference limits', () => {
    test('every admitted supplementary title can be read back without changing its spelling', () => {
        const title = '𠮷'.repeat(256);
        const next = {...configured, defaultTitle: title, disabled: [title]};
        const restored = JSON.parse(new TextDecoder().decode(encodePreferences(next)));
        validatePreferences(restored);
        expect(restored).toEqual(next);
        for (const invalid of [{defaultTitle: title + 'a'}, {disabled: [title + 'a']}, {disabled: ['a\0b']}, {defaultChoice: ['installed']}]) {
            expect(() => validatePreferences({...next, ...invalid})).toThrow('Invalid dictionary settings');
        }
    });

    test('rejects excess disabled titles before writing a snapshot the worker cannot reopen', () => {
        const disabled = Array.from({length: 4096}, (_, i) => String(i));
        expect(() => encodePreferences({...configured, disabled})).not.toThrow();
        expect(() => encodePreferences({...configured, disabled: [...disabled, 'extra']})).toThrow('Invalid dictionary settings');
    });

    test('checks the complete UTF-8 snapshot including escaped characters at the byte boundary', () => {
        const disabled = Array.from({length: 1024}, (_, i) => '𠮷'.repeat(250) + String(i));
        const next = {...configured, disabled};
        const size = () => new TextEncoder().encode(JSON.stringify(next)).byteLength;
        let left = MAX_PREFERENCE_BYTES - size();
        while (left > 259) {
            disabled.push('語'.repeat(85));
            left -= 258;
        }
        disabled.push('a'.repeat(left - 3));
        expect(encodePreferences(next)).toHaveLength(MAX_PREFERENCE_BYTES);
        disabled[disabled.length - 1] = disabled[disabled.length - 1].slice(1) + '"';
        expect(size()).toBe(MAX_PREFERENCE_BYTES + 1);
        expect(() => encodePreferences(next)).toThrow('too large');
    });
});
