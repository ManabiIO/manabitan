/*
 * Copyright (C) 2023-2026  Manabitan authors
 * Copyright (C) 2023-2025  Yomitan Authors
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

import {toError} from '../core/to-error.js';
import {
    createGlossarySearchQuery,
    glossaryPrefixUpperBound,
    glossarySearchTokens,
    scoreGlossarySearchMatch,
} from '../search/glossary-search.js';

export const GLOSSARY_SEARCH_INDEX_VERSION = 2;

export const GLOSSARY_SEARCH_BUILD_BATCH_SIZE = 192;

export const GLOSSARY_SEARCH_CANDIDATE_LIMIT = 400;

export const GLOSSARY_SEARCH_RESULT_LIMIT = 100;

/**
 * @typedef {object} GlossarySearchIndexHost
 * @property {() => number} getGeneration
 * @property {() => import('@sqlite.org/sqlite-wasm').Database|null} getDb
 * @property {() => import('@sqlite.org/sqlite-wasm').Database} requireDb
 * @property {Map<string, Promise<void>>} buildPromises
 * @property {(dictionaryNames: string[]) => Promise<void>} ensureDirectTermIndexesLoaded
 * @property {(generation: number, dictionaryNames?: string|Iterable<string>|null) => void} assertTermLookupGeneration
 * @property {(generation: number, dictionaryNames: string[]) => void} assertTermLookupAvailability
 * @property {(dictionaryName: string) => string} getTermRecordStorageName
 * @property {(storageName: string) => number} getDictionaryRecordCount
 * @property {(storageName: string, start: number, count: number) => number[]} getDictionaryIdBatch
 * @property {(ids: Iterable<number>) => Promise<Map<number, import('dictionary-database').DatabaseTermEntryWithId>>} fetchTermRowsByIds
 * @property {(sql: string) => import('@sqlite.org/sqlite-wasm').PreparedStatement} getCachedStatement
 * @property {(errors: Error[]) => void} quarantineBulkImportConnection
 * @property {(dictionaries: import('dictionary-database').DictionarySet) => string[]} getDictionaryNames
 * @property {(dictionaryNames: string[]) => string[]} getUnquarantinedTermDictionaryNames
 * @property {(values: Iterable<string>, prefix: string) => {clause: string, bind: Record<string, string>}} buildTextInClause
 * @property {(matchSource: import('dictionary-database').MatchSource, matchType: import('dictionary-database').MatchType, row: import('dictionary-database').DatabaseTermEntryWithId, index: number) => import('dictionary-database').TermEntry} createTerm
 * @property {(dictionaryName: string, onProgress?: (progress: {dictionary: string, processed: number, total: number}) => void, isCancelled?: () => boolean) => Promise<void>} ensureGlossarySearchIndexForDictionary
 * @property {(dictionaries: import('dictionary-database').DictionarySet, onProgress?: (progress: {dictionary: string, processed: number, total: number}) => void, isCancelled?: () => boolean) => Promise<void>} ensureGlossarySearchIndex
 * @property {(dictionaryName: string) => void} invalidateGlossarySearchIndex
 * @property {(value: unknown, fallback?: number) => number} asNumber
 */

/**
 * @param {GlossarySearchIndexHost} host
 * @param {string} dictionaryName
 */
export function invalidateGlossarySearchIndex(host, dictionaryName) {
    if (dictionaryName.length === 0 || host.getDb() === null) { return; }
    const db = host.requireDb();
    const bind = {$dictionary: dictionaryName};
    db.exec({sql: 'DELETE FROM termGlossaryTokens WHERE dictionary = $dictionary', bind});
    db.exec({sql: 'DELETE FROM termGlossarySearchTerms WHERE dictionary = $dictionary', bind});
    db.exec({sql: 'DELETE FROM dictionaryGlossarySearchIndex WHERE dictionary = $dictionary', bind});
}

/**
 * @param {GlossarySearchIndexHost} host
 * @param {string} dictionaryName
 * @param {(progress: {dictionary: string, processed: number, total: number}) => void} [onProgress]
 * @param {() => boolean} [isCancelled]
 * @returns {Promise<void>}
 */
export async function ensureGlossarySearchIndexForDictionary(host, dictionaryName, onProgress = () => {}, isCancelled = () => false) {
    const existing = host.buildPromises.get(dictionaryName);
    if (typeof existing !== 'undefined') {
        const generation = host.getGeneration();
        try {
            await existing;
        } catch (error) {
            // Cancellation belongs to the initiating search. A live waiter
            // may restart its build, but never after dictionary replacement.
            if (!(error instanceof DOMException) || error.name !== 'AbortError' || isCancelled()) {
                throw error;
            }
            host.assertTermLookupGeneration(generation, dictionaryName);
            return ensureGlossarySearchIndexForDictionary(host, dictionaryName, onProgress, isCancelled);
        }
        host.assertTermLookupGeneration(generation, dictionaryName);
        if (isCancelled()) { throw new DOMException('Glossary search indexing cancelled', 'AbortError'); }
        host.assertTermLookupAvailability(generation, [dictionaryName]);
        return;
    }
    const build = (async () => {
        const generation = host.getGeneration();
        await host.ensureDirectTermIndexesLoaded([dictionaryName]);
        host.assertTermLookupGeneration(generation, dictionaryName);
        if (isCancelled()) { throw new DOMException('Glossary search indexing cancelled', 'AbortError'); }
        // Direct-index loading may finish in the background with an
        // unavailable owner. Do not treat its incomplete record count as
        // authoritative or delete a previously complete glossary index.
        host.assertTermLookupAvailability(generation, [dictionaryName]);
        const storageName = host.getTermRecordStorageName(dictionaryName);
        const count = host.getDictionaryRecordCount(storageName);
        const db = host.requireDb();
        const current = db.selectObjects(
            'SELECT version, termCount FROM dictionaryGlossarySearchIndex WHERE dictionary = $dictionary LIMIT 1',
            {$dictionary: dictionaryName},
        )[0];
        if (
            typeof current !== 'undefined' &&
            host.asNumber(current.version, -1) === GLOSSARY_SEARCH_INDEX_VERSION &&
            host.asNumber(current.termCount, -1) === count
        ) {
            return;
        }

        host.invalidateGlossarySearchIndex(dictionaryName);
        for (let start = 0; start < count; start += GLOSSARY_SEARCH_BUILD_BATCH_SIZE) {
            if (isCancelled()) { throw new DOMException('Glossary search indexing cancelled', 'AbortError'); }
            const expected = Math.min(GLOSSARY_SEARCH_BUILD_BATCH_SIZE, count - start);
            const batch = host.getDictionaryIdBatch(storageName, start, expected);
            if (batch.length !== expected) {
                throw new Error(`Cannot build glossary search index for ${dictionaryName}: term count mismatch`);
            }
            const rows = await host.fetchTermRowsByIds(batch);
            host.assertTermLookupGeneration(generation, dictionaryName);
            if (isCancelled()) { throw new DOMException('Glossary search indexing cancelled', 'AbortError'); }
            host.assertTermLookupAvailability(generation, [dictionaryName]);
            // Other queries can evict cached statements while hydration or
            // the previous batch yields. Acquire them only for this
            // synchronous transaction, after the last asynchronous step.
            const insertTerm = host.getCachedStatement(
                'INSERT OR REPLACE INTO termGlossarySearchTerms(dictionary, termId, score) VALUES ($dictionary, $termId, $score)',
            );
            const insertToken = host.getCachedStatement(
                'INSERT OR IGNORE INTO termGlossaryTokens(dictionary, token, termId) VALUES ($dictionary, $token, $termId)',
            );
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const id of batch) {
                    const row = rows.get(id);
                    if (typeof row === 'undefined' || row.dictionary !== dictionaryName) {
                        throw new Error(`Cannot build glossary search index for ${dictionaryName}: missing authoritative term ${id}`);
                    }
                    insertTerm.reset(true);
                    insertTerm.bind({
                        $dictionary: dictionaryName,
                        $termId: id,
                        $score: row.score,
                    });
                    insertTerm.step();
                    for (const token of glossarySearchTokens(row.glossary)) {
                        insertToken.reset(true);
                        insertToken.bind({
                            $dictionary: dictionaryName,
                            $token: token,
                            $termId: id,
                        });
                        insertToken.step();
                    }
                }
                db.exec('COMMIT');
            } catch (error) {
                try {
                    db.exec('ROLLBACK');
                } catch (rollbackError) {
                    // Derived index writes must not leave a failed
                    // transaction attached to the shared lookup connection.
                    const errors = [toError(error), toError(rollbackError)];
                    host.quarantineBulkImportConnection(errors);
                    throw new AggregateError(errors, 'Glossary search indexing and rollback failed');
                }
                throw error;
            }
            const processed = start + batch.length;
            try { onProgress({dictionary: dictionaryName, processed, total: count}); } catch (_) { /* NOP */ }
            await new Promise((resolve) => { setTimeout(resolve, 0); });
            host.assertTermLookupGeneration(generation, dictionaryName);
            if (isCancelled()) { throw new DOMException('Glossary search indexing cancelled', 'AbortError'); }
            host.assertTermLookupAvailability(generation, [dictionaryName]);
        }

        if (isCancelled()) { throw new DOMException('Glossary search indexing cancelled', 'AbortError'); }
        host.assertTermLookupGeneration(generation, dictionaryName);
        host.assertTermLookupAvailability(generation, [dictionaryName]);
        db.exec({
            sql: `
                INSERT OR REPLACE INTO dictionaryGlossarySearchIndex(dictionary, version, termCount, completedAt)
                VALUES ($dictionary, $version, $termCount, $completedAt)
            `,
            bind: {
                $dictionary: dictionaryName,
                $version: GLOSSARY_SEARCH_INDEX_VERSION,
                $termCount: count,
                $completedAt: Date.now(),
            },
        });
    })();
    host.buildPromises.set(dictionaryName, build);
    try {
        await build;
    } finally {
        if (host.buildPromises.get(dictionaryName) === build) {
            host.buildPromises.delete(dictionaryName);
        }
    }
}

/**
 * @param {GlossarySearchIndexHost} host
 * @param {import('dictionary-database').DictionarySet} dictionaries
 * @param {(progress: {dictionary: string, processed: number, total: number}) => void} [onProgress]
 * @param {() => boolean} [isCancelled]
 * @returns {Promise<void>}
 */
export async function ensureGlossarySearchIndex(host, dictionaries, onProgress = () => {}, isCancelled = () => false) {
    const generation = host.getGeneration();
    for (const dictionaryName of host.getDictionaryNames(dictionaries)) {
        if (isCancelled()) { throw new DOMException('Glossary search indexing cancelled', 'AbortError'); }
        if (host.getUnquarantinedTermDictionaryNames([dictionaryName]).length === 0) { continue; }
        try {
            await host.ensureGlossarySearchIndexForDictionary(dictionaryName, onProgress, isCancelled);
        } catch (error) {
            host.assertTermLookupGeneration(generation);
            if (isCancelled()) { throw new DOMException('Glossary search indexing cancelled', 'AbortError'); }
            // Discovery can quarantine authoritative storage while building
            // its derived index. Keep healthy owners searchable, but never
            // hide cancellation, mutation or a failure of a usable owner.
            if (host.getUnquarantinedTermDictionaryNames([dictionaryName]).length > 0) { throw error; }
        }
    }
}

/**
 * Finds term rows by English/Latin glossary text. All persisted postings are
 * verified against the real glossary before publication.
 * @param {GlossarySearchIndexHost} host
 * @param {string} text
 * @param {import('dictionary-database').DictionarySet} dictionaries
 * @param {number} [limit=GLOSSARY_SEARCH_RESULT_LIMIT]
 * @param {(progress: {dictionary: string, processed: number, total: number}) => void} [onProgress]
 * @param {() => boolean} [isCancelled]
 * @returns {Promise<import('dictionary-database').TermEntry[]>}
 */
export async function findTermsByGlossary(host, text, dictionaries, limit = GLOSSARY_SEARCH_RESULT_LIMIT, onProgress = () => {}, isCancelled = () => false) {
    const query = createGlossarySearchQuery(text);
    if (query === null || dictionaries.size === 0 || limit <= 0) { return []; }
    const generation = host.getGeneration();
    const dictionaryNames = host.getDictionaryNames(dictionaries);
    if (isCancelled()) { throw new DOMException('Glossary search cancelled', 'AbortError'); }
    let lookupDictionaryNames = host.getUnquarantinedTermDictionaryNames(dictionaryNames);
    // Let index construction perform its bounded direct-index load/repair
    // first. It can recover transiently unavailable owners before search
    // needs to decide whether their results are complete.
    await host.ensureGlossarySearchIndex(new Set(lookupDictionaryNames), onProgress, isCancelled);
    host.assertTermLookupGeneration(generation);
    if (isCancelled()) { throw new DOMException('Glossary search cancelled', 'AbortError'); }
    lookupDictionaryNames = host.getUnquarantinedTermDictionaryNames(dictionaryNames);
    host.assertTermLookupAvailability(generation, lookupDictionaryNames);
    if (isCancelled()) { throw new DOMException('Glossary search cancelled', 'AbortError'); }
    if (lookupDictionaryNames.length === 0) { return []; }

    // Stale postings from quarantined owners must not fill the bounded SQL
    // candidate list before healthy matches can be hydrated.
    const {clause: dictionaryClause, bind: dictionaryBind} = host.buildTextInClause(lookupDictionaryNames, 'glossaryDict');
    const requiredTokens = query.tokens.slice(0, -1);
    const upper = glossaryPrefixUpperBound(query.prefix);
    /** @type {Record<string, string|number>} */
    const bind = {
        ...dictionaryBind,
        $prefix: query.prefix,
        $candidateLimit: GLOSSARY_SEARCH_CANDIDATE_LIMIT,
        ...(upper === null ? {} : {$prefixUpper: upper}),
    };
    let tokenCondition = upper === null ?
        'p.token >= $prefix' :
        '(p.token >= $prefix AND p.token < $prefixUpper)';
    let requiredCountSql = '';
    if (requiredTokens.length > 0) {
        const {clause, bind: tokenBind} = host.buildTextInClause(requiredTokens, 'glossaryToken');
        Object.assign(bind, tokenBind);
        tokenCondition = `(p.token IN (${clause}) OR ${tokenCondition})`;
        requiredCountSql = `
            AND SUM(CASE WHEN p.token IN (${clause}) THEN 1 ELSE 0 END) = ${requiredTokens.length}
        `;
    }
    const prefixCase = upper === null ?
        'p.token >= $prefix' :
        '(p.token >= $prefix AND p.token < $prefixUpper)';
    const sql = `
        SELECT p.termId
        FROM termGlossaryTokens p
        INNER JOIN termGlossarySearchTerms t
            ON t.dictionary = p.dictionary AND t.termId = p.termId
        WHERE p.dictionary IN (${dictionaryClause})
          AND ${tokenCondition}
        GROUP BY p.dictionary, p.termId
        HAVING SUM(CASE WHEN ${prefixCase} THEN 1 ELSE 0 END) > 0
          ${requiredCountSql}
        ORDER BY MAX(CASE WHEN p.token = $prefix THEN 1 ELSE 0 END) DESC,
                 MAX(t.score) DESC,
                 p.termId ASC
        LIMIT $candidateLimit
    `;
    const stmt = host.getCachedStatement(sql);
    stmt.reset(true);
    stmt.bind(bind);
    /** @type {number[]} */
    const ids = [];
    while (stmt.step()) {
        const row = /** @type {import('core').SafeAny} */ (stmt.get({}));
        const id = host.asNumber(row.termId, -1);
        if (id > 0) { ids.push(id); }
    }
    if (ids.length === 0) { return []; }
    const rows = await host.fetchTermRowsByIds(ids);
    host.assertTermLookupGeneration(generation, lookupDictionaryNames);
    if (isCancelled()) { throw new DOMException('Glossary search cancelled', 'AbortError'); }
    host.assertTermLookupAvailability(generation, lookupDictionaryNames);

    const dictionaryOrder = new Map(dictionaryNames.map((name, index) => [name, index]));
    /** @type {Array<{row: import('dictionary-database').DatabaseTermEntryWithId, match: NonNullable<ReturnType<typeof scoreGlossarySearchMatch>>, dictionaryIndex: number}>} */
    const ranked = [];
    for (const id of ids) {
        const row = rows.get(id);
        if (typeof row === 'undefined') { continue; }
        const match = scoreGlossarySearchMatch(row.glossary, query);
        if (match === null) { continue; }
        ranked.push({
            row,
            match,
            dictionaryIndex: dictionaryOrder.get(row.dictionary) ?? Number.MAX_SAFE_INTEGER,
        });
    }
    ranked.sort((a, b) => (
        a.match.tier - b.match.tier ||
        a.match.phraseIndex - b.match.phraseIndex ||
        b.row.score - a.row.score ||
        a.dictionaryIndex - b.dictionaryIndex ||
        a.row.id - b.row.id
    ));
    return ranked.slice(0, limit).map(({row}, index) => host.createTerm('term', 'exact', row, index));
}
