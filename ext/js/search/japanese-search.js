/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2017-2022  Yomichan Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */
import {convertToHiragana} from '../language/ja/japanese-wanakana.js';

/**
 * Live input and spelling alternatives share a Unicode code point limit.
 * @param {string} value
 * @returns {boolean}
 */
export function isWithinSearchLengthLimit(value) {
    if (value.length <= 256) { return true; }
    if (value.length > 512) { return false; }
    let characters = 0;
    for (let index = 0; index < value.length;) {
        const codePoint = value.codePointAt(index);
        index += typeof codePoint === 'number' && codePoint > 0xffff ? 2 : 1;
        if (++characters > 256) { return false; }
    }
    return true;
}

/**
 * Search alternatives, not a transliteration of the user's editable text.
 * Keep literal spelling first, preserve Han compatibility characters, and bound
 * ambiguous long-vowel expansion. Use the existing converter/deinflector.
 * @param {string} value
 * @param {boolean} [preferLiteral] Dictionary cross-references may include significant whitespace.
 * @throws {RangeError} The query exceeds the length limit or contains NUL.
 * @returns {string[]}
 */
export function japaneseSearchQueries(value, preferLiteral = false) {
    if (!isWithinSearchLengthLimit(value) || value.includes('\0')) {
        throw new RangeError('Use a dictionary query of 256 characters or fewer.');
    }
    const raw = value.trim();
    if (!raw) {
        return [];
    }
    const result = preferLiteral && value !== raw ? [value, raw] : [raw];
    const normalized = raw.replace(/[^\uF900-\uFAFF\u{2F800}-\u{2FA1F}]+/gu, (part) => part.normalize('NFC')).replace(/[\uff01-\uff9f]+/g, (part) => part.normalize('NFKC'));
    /** @param {string} text */
    const add = (text) => {
        if (text && !result.includes(text) && result.length < 8) {
            result.push(text);
        }
    };
    add(normalized);
    if (!/[a-zāīūēōâîûêô]/i.test(normalized)) {
        return result;
    }
    /** @type {Record<string, string[]>} */
    const vowels = {ā: ['aa'], â: ['aa'], ī: ['ii'], î: ['ii'], ū: ['uu'], û: ['uu'], ē: ['ee', 'ei'], ê: ['ee', 'ei'], ō: ['ou', 'oo'], ô: ['ou', 'oo']};
    let alternatives = [''];
    for (const character of normalized.toLowerCase().replace(/[’ʼ]/g, "'")) {
        const expansions = vowels[character] ?? [character];
        alternatives = alternatives.flatMap((prefix) => expansions.map((suffix) => prefix + suffix)).slice(0, 6);
    }
    for (const alternative of alternatives) {
        const kana = convertToHiragana(alternative);
        // Do not turn English or an unfinished romaji syllable into a different
        // partial Japanese query by stripping its remaining Latin characters.
        if (!/[a-zāīūēōâîûêô]/i.test(kana)) {
            add(kana);
        }
    }
    return result;
}

/**
 * Prefix fallback is deliberately conservative: at least two Japanese code
 * points and no remaining Latin letters. This lets completed kana converted
 * from romaji participate without interpreting arbitrary English as Japanese.
 * @param {string} query
 * @returns {boolean}
 */
export function isJapanesePrefixCandidate(query) {
    if (/\p{Script=Latin}/u.test(query)) { return false; }
    const japaneseLetters = query.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー]/gu);
    if (japaneseLetters === null || japaneseLetters.length < 2) { return false; }
    return /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(query);
}

/**
 * Exact/deinflected results retain the translator's ordering. Only try spelling
 * alternatives when the literal query has no full match; never fuse homophones or
 * override an installed dictionary's lexical identities with a surface key.
 *
 * An optional prefix lookup runs only after every exact/deinflected candidate
 * fails to cover its full query. The translator can return a shorter leading
 * word for an unfinished query; retain that result if completion also misses.
 * @template {{dictionaryEntries: unknown[], originalTextLength?: number, dictionaryAvailability?: import('translator').DictionaryAvailability[]}} T
 * @param {string} text
 * @param {(query: string) => Promise<T>} lookup
 * @param {() => void|boolean} [guard] Throw to abort, or return false to retire a superseded display lookup.
 * @param {((query: string) => Promise<T>) | null} [prefixLookup]
 * @param {boolean} [preferLiteral] Try the original cross-reference before trimmed alternatives.
 * @returns {Promise<{result: T|null, matchedQuery: string, matchType: 'exact'|'prefix'}>}
 */
export async function findJapaneseSearch(text, lookup, guard = () => {}, prefixLookup = null, preferLiteral = false) {
    const queries = japaneseSearchQueries(text, preferLiteral);
    /** @type {{result: T, matchedQuery: string, matchType: 'exact'} | null} */
    let leadingResult = null;
    for (const matchType of /** @type {const} */ (['exact', 'prefix'])) {
        const find = matchType === 'exact' ? lookup : prefixLookup;
        if (find === null) { break; }
        for (const query of queries) {
            if (matchType === 'prefix' && (!isJapanesePrefixCandidate(query) || query.endsWith('*'))) { continue; }
            if (guard() === false) { return {result: null, matchedQuery: text, matchType}; }
            const result = await find(query);
            if (guard() === false) { return {result: null, matchedQuery: text, matchType}; }
            if (result.dictionaryAvailability?.length) {
                // Stop on an incomplete lookup. A warning-only response must
                // not erase healthy results from an earlier spelling.
                if (leadingResult !== null && result.dictionaryEntries.length === 0) {
                    return {...leadingResult, result: {...leadingResult.result, dictionaryAvailability: result.dictionaryAvailability}};
                }
                return {result, matchedQuery: query, matchType};
            }
            if (result.dictionaryEntries.length === 0) { continue; }
            // The translator reports the original span in UTF-16 units for
            // this spelling. Callers without a span retain first-hit behavior.
            if (matchType === 'prefix' || typeof result.originalTextLength !== 'number' || result.originalTextLength >= query.length) {
                return {result, matchedQuery: query, matchType};
            }
            leadingResult ??= {result, matchedQuery: query, matchType: 'exact'};
        }
    }
    return leadingResult ?? {result: null, matchedQuery: text.trim(), matchType: 'exact'};
}
