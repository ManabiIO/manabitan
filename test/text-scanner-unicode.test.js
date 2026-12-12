/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {expect, vi} from 'vitest';
import {DOMTextScanner} from '../ext/js/dom/dom-text-scanner.js';
import {TextSourceElement} from '../ext/js/dom/text-source-element.js';
import {TextSourceGenerator} from '../ext/js/dom/text-source-generator.js';
import {TextSourceRange} from '../ext/js/dom/text-source-range.js';
import {TextScanner} from '../ext/js/language/text-scanner.js';
import {createDomTest} from './fixtures/dom-test.js';

const test = createDomTest();
const kinds = ['range', 'element'];
const optionsContext = {depth: 0, url: 'https://example.test/'};

/**
 * Offsets into DOM nodes/element strings use UTF-16, but movement uses code points.
 * @param {Document} document
 * @param {string} kind
 * @param {string} text
 * @param {number} [start]
 * @param {number} [end]
 * @returns {import('text-source').TextSource}
 */
function createSource(document, kind, text, start = 0, end = start) {
    const element = document.createElement(kind === 'element' ? 'button' : 'span');
    const node = document.createTextNode(text);
    element.append(node);
    document.body.append(element);
    if (kind === 'element') { return new TextSourceElement(element, text, start, end); }
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    return TextSourceRange.create(range);
}

/**
 * @param {import('vitest').Mock} lookup
 * @param {boolean} layoutAwareScan
 * @returns {TextScanner}
 */
function createScanner(lookup, layoutAwareScan) {
    const scanner = new TextScanner({
        browser: 'chrome',
        node: window,
        api: /** @type {import('../ext/js/comm/api.js').API} */ (/** @type {unknown} */ ({termsFind: lookup})),
        getSearchContext: () => ({optionsContext, detail: {documentTitle: 'unicode'}}),
        searchTerms: true,
        searchKanji: false,
        textSourceGenerator: new TextSourceGenerator(),
    });
    scanner.setOptions({scanLength: 20, layoutAwareScan, sentenceParsingOptions: {scanExtent: 0, terminationCharacterMode: 'none', terminationCharacters: []}});
    return scanner;
}

/**
 * @param {string} match
 * @returns {import('api').ApiReturn<'termsFind'>}
 */
function hit(match) {
    const entry = /** @type {import('dictionary').TermDictionaryEntry} */ (/** @type {unknown} */ ({dictionary: 'test', definitions: []}));
    return {dictionaryEntries: [entry], originalTextLength: match.length};
}

test.for(kinds.flatMap((kind) => [false, true].flatMap((layoutAwareScan) => [
    '\u{20bb7}', '\u{20bb7}野家', '猫\u{20bb7}', '\u{20bb7}\u{20000}', '猫',
].map((match) => ({kind, layoutAwareScan, match})))))('selects only the matched text: %j', async ({kind, layoutAwareScan, match}, {window}) => {
    const lookup = vi.fn().mockResolvedValue(hit(match));
    const scanner = createScanner(lookup, layoutAwareScan);
    const source = createSource(window.document, kind, `${match}を見る`);
    const success = vi.fn();
    const error = vi.fn();
    scanner.on('searchSuccess', success);
    scanner.on('searchError', error);

    await scanner.search(source);

    expect(error).not.toHaveBeenCalled();
    expect(success).toHaveBeenCalledOnce();
    const result = success.mock.calls[0][0];
    expect(result.textSource.text()).toBe(match);
    expect(result.sentence).toEqual({text: match, offset: 0});
    expect(scanner.getCurrentTextSource()?.text()).toBe(match);
    expect(lookup).toHaveBeenCalledOnce();
});

test.for([false, true])('a supplementary kanji split across text nodes is one lookup and selection unit (layout=%s)', async (layout, {window}) => {
    const {document} = window;
    const node = document.createTextNode('前𠮷野');
    document.body.append(node);
    const tail = node.splitText(2);
    const forward = new DOMTextScanner(node, 1, !layout, layout).seek(1);
    expect(forward.content).toBe('𠮷');
    expect(forward.node).toBe(tail);
    expect(forward.offset).toBe(1);
    expect(forward.seek(1).content).toBe('𠮷野');
    const backward = new DOMTextScanner(tail, 1, !layout, layout, true).seek(-1);
    expect(backward.content).toBe('𠮷');
    expect(backward.node).toBe(node);
    expect(backward.offset).toBe(1);
    expect(backward.seek(-1).content).toBe('前𠮷');

    const range = document.createRange();
    range.setStart(node, 1);
    range.collapse(true);
    const source = TextSourceRange.create(range);
    const lookup = vi.fn().mockResolvedValue(hit('𠮷'));
    const scanner = createScanner(lookup, layout);
    await scanner.search(source);
    expect(lookup.mock.calls[0][0]).toBe('𠮷野');
    const selected = scanner.getCurrentTextSource();
    expect(selected?.text()).toBe('𠮷');
    expect(selected instanceof TextSourceRange && selected.range.toString()).toBe('𠮷');
});

test('collapsed spaces can end a seek immediately before a split pair in either direction', ({window}) => {
    const {document} = window;
    const node = document.createTextNode('前  𠮷  後');
    document.body.append(node);
    const tail = node.splitText(4);
    tail.before(document.createTextNode(''));
    const forward = new DOMTextScanner(node, 0).seek(2);
    expect(forward.content).toBe('前 ');
    expect(forward.node).toBe(node);
    expect(forward.offset).toBe(3);
    expect(forward.seek(1).content).toBe('前 𠮷');
    const backward = new DOMTextScanner(tail, tail.length).seek(-2);
    expect(backward.content).toBe(' 後');
    expect(backward.node).toBe(tail);
    expect(backward.offset).toBe(1);
    expect(backward.seek(-1).content).toBe('𠮷 後');
});

test('a split pair does not extend a scan past a text-node root', ({window}) => {
    const node = window.document.createTextNode('𠮷');
    window.document.body.append(node);
    const tail = node.splitText(1);
    expect(new DOMTextScanner(node, 0).seek(1, node).content).toBe('\ud842');
    expect(new DOMTextScanner(tail, 1).seek(-1, tail).content).toBe('\udfb7');
});

test('successive seeks continue at the last offset after crossing nodes', ({window}) => {
    const {document} = window;
    const node = document.createTextNode('猫犬鳥魚');
    document.body.append(node);
    const tail = node.splitText(2);
    const forward = new DOMTextScanner(node, 1).seek(2).seek(1);
    const backward = new DOMTextScanner(tail, 1).seek(-2).seek(-1);
    expect(forward.content).toBe('犬鳥魚');
    expect(backward.content).toBe('猫犬鳥');
    expect(forward.seek(1).seek(1).content).toBe('犬鳥魚');
    expect(backward.seek(-1).seek(-1).content).toBe('猫犬鳥');
});

test.for(kinds)('shortened fallback preserves the matched code-point span: %s', async (kind, {window}) => {
    const match = '\u{20bb7}野家';
    const lookup = vi.fn()
        .mockResolvedValueOnce({dictionaryEntries: [], originalTextLength: 0})
        .mockResolvedValueOnce(hit(match));
    const scanner = createScanner(lookup, false);
    await scanner.search(createSource(window.document, kind, `${match}。次`));
    expect(lookup.mock.calls.map(([query]) => query)).toEqual([`${match}。次`, match]);
    expect(scanner.getCurrentTextSource()?.text()).toBe(match);
});

test.for(kinds)('availability-only results still select one complete character: %s', async (kind, {window}) => {
    const dictionaryAvailability = [{dictionary: 'test', status: 'temporarilyUnavailable'}];
    const lookup = vi.fn().mockResolvedValue({dictionaryEntries: [], originalTextLength: 0, dictionaryAvailability});
    const scanner = createScanner(lookup, false);
    const success = vi.fn();
    scanner.on('searchSuccess', success);
    await scanner.search(createSource(window.document, kind, '\u{20bb7}野家'));
    expect(scanner.getCurrentTextSource()?.text()).toBe('\u{20bb7}');
    expect(success).toHaveBeenCalledWith(expect.objectContaining({dictionaryAvailability}));
});

test.for(kinds.flatMap((kind) => ['\u{20bb7}', '\u{20bb7}\u{20000}', '猫', '\ud800', '\udc00'].map((text) => ({kind, text}))))(
    'source movement returns code points, not UTF-16 units: %j',
    ({kind, text}, {window}) => {
        const count = [...text].length;
        const source = createSource(window.document, kind, `${text}猫${text}`);
        expect(source.setEndOffset(count, false, false)).toBe(count);
        expect(source.text()).toBe(text);
        expect(source.setEndOffset(count + 1, true, false)).toBe(count + 1);
        expect(source.text()).toBe(`${text}猫${text}`);
        expect(source.setEndOffset(100, true, false)).toBe(0);

        window.document.body.replaceChildren();
        const backward = createSource(window.document, kind, `${text}猫`, text.length, text.length + 1);
        expect(backward.setStartOffset(count, false)).toBe(count);
        expect(backward.text()).toBe(`${text}猫`);
        expect(backward.setStartOffset(100, false)).toBe(0);
    },
);

test.for(kinds.flatMap((kind) => [
    {text: '\u{20bb7}。猫。犬\u{20bb7}\u{20bb7}', expected: {text: '猫。', offset: 0}},
    {text: '\u{20bb7}猫犬\u{20000}', expected: {text: '\u{20bb7}猫犬\u{20000}', offset: 1}},
].map((data) => ({kind, ...data}))))('sentence boundaries and offsets use code points: %j', ({kind, text, expected}, {window}) => {
    const start = text.indexOf('猫');
    const source = createSource(window.document, kind, text, start, start + 1);
    const result = new TextSourceGenerator().extractSentence(source, false, 100, true, new Map([['。', [false, true]]]), new Map(), new Map());
    expect(result).toEqual(expected);
    expect([...result.text][result.offset]).toBe('猫');
    expect(source.text()).toBe('猫');
});

test.for([
    {word: 're\u0301sume\u0301', offset: 3},
    {word: 'nai\u0308ve', offset: 4},
    {word: 'किताब', offset: 2},
    {word: 'كِتاب', offset: 2},
])('word scanning keeps combining marks with their base letters: %j', ({word, offset}, {window}) => {
    const node = window.document.createTextNode(`first ${word} last`);
    const scanner = new DOMTextScanner(node, 6 + offset, true, false, true).seek(-20);

    expect(scanner.offset).toBe(6);
    expect(scanner.content).toBe(word.slice(0, offset));
});

test('a word lookup after a decomposed accent searches the complete word', async ({window}) => {
    const word = 're\u0301sume\u0301';
    const lookup = vi.fn().mockResolvedValue(hit(word));
    const scanner = createScanner(lookup, false);
    scanner.language = 'fr';
    scanner.setOptions({scanResolution: 'word'});
    const source = createSource(window.document, 'range', `un ${word} utile`, 6);

    await scanner.search(source);

    expect(lookup.mock.calls[0][0]).toBe(`${word} utile`);
    expect(scanner.getCurrentTextSource()?.text()).toBe(word);
});
