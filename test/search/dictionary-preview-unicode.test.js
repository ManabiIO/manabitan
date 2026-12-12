/*
 * Copyright (C) 2026 Manabitan Authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {describe, expect, test} from 'vitest';
import {dictionaryPreview, glossaryPreview} from '../../ext/js/search/dictionary-preview.js';

/**
 * @param {string} term
 * @param {string} reading
 * @param {string} dictionary
 * @param {string} tag
 * @returns {import('dictionary').TermDictionaryEntry[]}
 */
function entries(term, reading, dictionary, tag) {
    return /** @type {import('dictionary').TermDictionaryEntry[]} */ (/** @type {unknown} */ ([{
        headwords: [{term, reading, headwordIndex: 0}],
        definitions: [{
            id: 1,
            dictionary,
            headwordIndices: [],
            entries: ['Japanese dictionary gloss'],
            tags: [{name: tag}],
        }],
    }]));
}

describe('dictionary search preview Unicode clipping', () => {
    test('compact results distinguish an unavailable dictionary from an ordinary miss', () => {
        expect(dictionaryPreview([])).toEqual({items: [], hasMore: false});
        expect(dictionaryPreview([], [{dictionary: 'Unavailable', generationId: 'private', status: 'repairPending', reason: 'internal'}])).toEqual({
            items: [],
            hasMore: false,
            incomplete: true,
        });
    });

    test('identifies the definition that supplied the visible sense', () => {
        const rows = entries('生', 'なま', 'Displayed', 'noun');
        const first = rows[0].definitions[0];
        rows[0].definitions.unshift(
            {...first, id: 42, dictionary: 'Another reading', headwordIndices: [1]},
            {...first, id: 43, dictionary: 'Empty', entries: ['   ']},
        );
        const {items: [item]} = dictionaryPreview(rows);
        expect(item.senses.map(({source}) => source)).toEqual(['Displayed']);
        expect(JSON.parse(item.id)).toEqual([0, 'Displayed', 1, '生', 'なま']);
        rows[0].definitions.splice(1);
        expect(dictionaryPreview(rows).items[0].senses).toEqual([]);
        expect(JSON.parse(dictionaryPreview(rows).items[0].id)).toEqual([0, null, null, '生', 'なま']);
    });

    test('whitespace does not consume the visible text limit or hide later words', () => {
        const indent = ' \n\t'.repeat(150);
        expect(glossaryPreview([indent, {tag: 'span', content: indent + 'house' + indent + 'cat'}])).toBe('house cat');
        expect(glossaryPreview(['house', indent, 'cat'], 9)).toBe('house cat');
        expect(glossaryPreview('house' + indent + 'cat', 7)).toBe('house c…');
        expect(glossaryPreview(['house cat', '    '], 9)).toBe('house cat');
        expect(glossaryPreview(' '.repeat(1_000_000) + 'unreachable')).toBe('…');
    });

    test('a supplementary character split by display limits is omitted, not corrupted', () => {
        const term = 'a'.repeat(255) + '𠮷';
        const reading = 'b'.repeat(255) + '𠮷';
        const dictionary = 'c'.repeat(255) + '𠮷';
        const tag = 'd'.repeat(39) + '𠮷';
        const {items, hasMore} = dictionaryPreview(entries(term, reading, dictionary, tag));
        expect(hasMore).toBe(false);
        expect(items).toHaveLength(1);
        expect(items[0].term).toBe('a'.repeat(255));
        expect(items[0].reading).toBe('b'.repeat(255));
        expect(items[0].senses[0].source).toBe('c'.repeat(255));
        expect(items[0].senses[0].tags).toEqual(['d'.repeat(39)]);
        const [, idDictionary, , idTerm, idReading] = JSON.parse(items[0].id);
        expect([idDictionary, idTerm, idReading]).toEqual(['c'.repeat(255), 'a'.repeat(255), 'b'.repeat(255)]);
    });

    test('a complete supplementary character ending at the limit is preserved', () => {
        const term = 'a'.repeat(254) + '𠮷';
        const reading = 'b'.repeat(254) + '𠮷';
        const dictionary = 'c'.repeat(254) + '𠮷';
        const tag = 'd'.repeat(38) + '𠮷';
        const {items} = dictionaryPreview(entries(term, reading, dictionary, tag));
        expect(items[0].term).toBe(term);
        expect(items[0].reading).toBe(reading);
        expect(items[0].senses[0].source).toBe(dictionary);
        expect(items[0].senses[0].tags).toEqual([tag]);
        const [, idDictionary, , idTerm, idReading] = JSON.parse(items[0].id);
        expect([idDictionary, idTerm, idReading]).toEqual([dictionary, term, reading]);
    });

    test('ordinary short preview content and stable identity are unchanged', () => {
        const {items} = dictionaryPreview(entries('猫', 'ねこ', 'Jitendex', 'noun'));
        expect(items[0].term).toBe('猫');
        expect(items[0].reading).toBe('ねこ');
        expect(items[0].senses[0]).toEqual({source: 'Jitendex', text: 'Japanese dictionary gloss', tags: ['noun']});
        expect(JSON.parse(items[0].id)).toEqual([0, 'Jitendex', 1, '猫', 'ねこ']);
    });
    test('glossary preview reports content skipped by the node budget', () => {
        /** @type {unknown[]} */
        const oversized = Array.from({length: 300}, () => ({type: 'image'}));
        oversized.push({type: 'text', text: 'late definition'});
        expect(glossaryPreview(oversized)).toBe('…');
    });

    test('malformed over-deep glossary content stays safely excluded', () => {
        /** @type {unknown} */
        let nested = 'deep definition';
        for (let i = 0; i < 26; ++i) { nested = [nested]; }
        expect(glossaryPreview(nested)).toBe('');
    });

    test('glossary preview does not show truncation for content within its limits', () => {
        expect(glossaryPreview([{type: 'image'}, 'short definition'])).toBe('short definition');
        expect(glossaryPreview('')).toBe('');
    });
});
