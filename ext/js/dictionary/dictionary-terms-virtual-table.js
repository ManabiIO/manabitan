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

const TERMS_VTAB_IDX_DICTIONARY_EQ = 1 << 0;
const TERMS_VTAB_IDX_EXPRESSION_EQ = 1 << 1;
const TERMS_VTAB_IDX_READING_EQ = 1 << 2;
const TERMS_VTAB_IDX_SEQUENCE_EQ = 1 << 3;
const TERMS_VTAB_IDX_ROWID_EQ = 1 << 4;

export const TERMS_VIRTUAL_TABLE_SCHEMA = `
    CREATE TABLE x(
        dictionary TEXT,
        expression TEXT,
        reading TEXT,
        expressionReverse TEXT,
        readingReverse TEXT,
        entryContentId INTEGER,
        entryContentOffset INTEGER,
        entryContentLength INTEGER,
        entryContentDictName TEXT,
        definitionTags TEXT,
        termTags TEXT,
        rules TEXT,
        score INTEGER,
        glossaryJson TEXT,
        sequence INTEGER
    )
`;

/**
 * @typedef {object} TermsVtabRecord
 * @property {string} dictionary
 * @property {string} expression
 * @property {string} reading
 * @property {string|null} expressionReverse
 * @property {string|null} readingReverse
 * @property {number} entryContentOffset
 * @property {number} entryContentLength
 * @property {string} entryContentDictName
 * @property {number} score
 * @property {number} sequence
 */

/**
 * @typedef {object} TermsVtabRecordStore
 * @property {number} size
 * @property {() => Iterable<number>} getAllIds
 * @property {(id: number) => TermsVtabRecord|undefined} getById
 */

/**
 * @typedef {object} TermsVtabCursorState
 * @property {number[]} ids
 * @property {number} index
 */

/**
 * @typedef {object} SqliteVtabConstraint
 * @property {number} $usable
 * @property {number} $op
 * @property {number} $iColumn
 */

/**
 * @typedef {object} SqliteVtabConstraintUsage
 * @property {number} $argvIndex
 * @property {number} $omit
 */

/**
 * @typedef {object} SqliteVtabIndexInfo
 * @property {number} $nConstraint
 * @property {number} $idxNum
 * @property {number} $estimatedRows
 * @property {number} $estimatedCost
 * @property {(index: number) => SqliteVtabConstraint|null|undefined} nthConstraint
 * @property {(index: number) => SqliteVtabConstraintUsage|null|undefined} nthConstraintUsage
 */

/**
 * @typedef {object} SqliteVtabApi
 * @property {(config: {catchExceptions: boolean, methods: Record<string, (...args: unknown[]) => number>}) => import('@sqlite.org/sqlite-wasm').sqlite3_module} setupModule
 * @property {(ptr: number) => SqliteVtabIndexInfo} xIndexInfo
 * @property {{create: (ptr: number) => unknown, dispose: (ptr: number) => void}} xVtab
 * @property {{create: (ptr: number) => {pointer: number}, dispose: (ptr: number) => void}} xCursor
 * @property {(ptr: number, rowId: number) => void} xRowid
 */

/**
 * @typedef {object} SqliteVtabCapi
 * @property {number} SQLITE_INDEX_CONSTRAINT_EQ
 * @property {number} SQLITE_READONLY
 * @property {(pDb: number, schema: string) => number} sqlite3_declare_vtab
 * @property {(argc: number, argv: number) => unknown[]} sqlite3_values_to_js
 * @property {(pContext: number) => void} sqlite3_result_null
 * @property {(pContext: number, value: unknown) => void} sqlite3_result_js
 * @property {(dbPointer: number, name: string, vtabModule: import('@sqlite.org/sqlite-wasm').sqlite3_module, aux: number) => number} sqlite3_create_module
 */

/**
 * @typedef {object} TermsVtabRegistrationOptions
 * @property {import('@sqlite.org/sqlite-wasm').Sqlite3Static} sqlite3
 * @property {import('@sqlite.org/sqlite-wasm').Database} db
 * @property {TermsVtabRecordStore} termRecordStore
 * @property {Map<number, TermsVtabCursorState>} cursorState
 * @property {(value: unknown, fallback?: number) => number} asNumber
 * @property {(value: unknown) => string} asString
 * @property {(dictionaryName: string) => string} getTermRecordStorageName
 * @property {(storageName: string) => string} getDictionaryNameForTermRecordStorage
 */

/**
 * Registers the read-only `manabitan_terms` SQLite virtual table module backed
 * by the OPFS term-record store.
 * @param {TermsVtabRegistrationOptions} options
 * @returns {import('@sqlite.org/sqlite-wasm').sqlite3_module}
 * @throws {Error} If SQLite vtab support is unavailable or registration fails.
 */
export function registerTermsVirtualTableModule(options) {
    const {
        sqlite3,
        db,
        termRecordStore,
        cursorState: termsVtabCursorState,
        asNumber,
        asString,
        getTermRecordStorageName,
        getDictionaryNameForTermRecordStorage,
    } = options;
    const dbPointer = db.pointer;
    if (typeof dbPointer !== 'number') {
        throw new Error('sqlite database pointer is unavailable');
    }
    const rawVtab = /** @type {unknown} */ (Reflect.get(sqlite3, 'vtab'));
    if (typeof rawVtab === 'undefined') {
        throw new Error('sqlite vtab API is unavailable');
    }
    const vtab = /** @type {SqliteVtabApi} */ (rawVtab);
    const capi = /** @type {SqliteVtabCapi} */ (/** @type {unknown} */ (sqlite3.capi));
    const eqOp = typeof capi.SQLITE_INDEX_CONSTRAINT_EQ === 'number' ? capi.SQLITE_INDEX_CONSTRAINT_EQ : 2;
    /**
     * @param {unknown} value
     * @returns {number}
     */
    const toPtr = (value) => asNumber(value, 0);

    const typedModule = vtab.setupModule({
        catchExceptions: true,
        methods: {
            /**
             * @param {unknown} pDb
             * @param {unknown} _pAux
             * @param {unknown} _argc
             * @param {unknown} _argv
             * @param {unknown} ppVtab
             * @returns {number}
             */
            xCreate(pDb, _pAux, _argc, _argv, ppVtab) {
                const rc = capi.sqlite3_declare_vtab(toPtr(pDb), TERMS_VIRTUAL_TABLE_SCHEMA);
                if (rc !== 0) { return rc; }
                vtab.xVtab.create(toPtr(ppVtab));
                return 0;
            },
            /**
             * @param {unknown} pDb
             * @param {unknown} _pAux
             * @param {unknown} _argc
             * @param {unknown} _argv
             * @param {unknown} ppVtab
             * @returns {number}
             */
            xConnect(pDb, _pAux, _argc, _argv, ppVtab) {
                const rc = capi.sqlite3_declare_vtab(toPtr(pDb), TERMS_VIRTUAL_TABLE_SCHEMA);
                if (rc !== 0) { return rc; }
                vtab.xVtab.create(toPtr(ppVtab));
                return 0;
            },
            /**
             * @param {unknown} _pVtab
             * @param {unknown} pIdxInfo
             * @returns {number}
             */
            xBestIndex(_pVtab, pIdxInfo) {
                const idxInfo = vtab.xIndexInfo(toPtr(pIdxInfo));
                let argvIndex = 1;
                let idxNum = 0;
                for (let i = 0; i < idxInfo.$nConstraint; ++i) {
                    const constraint = idxInfo.nthConstraint(i);
                    if (!constraint || constraint.$usable === 0 || constraint.$op !== eqOp) { continue; }
                    const column = toPtr(constraint.$iColumn);
                    const usage = idxInfo.nthConstraintUsage(i);
                    if (!usage) { continue; }
                    switch (column) {
                        case -1:
                            idxNum |= TERMS_VTAB_IDX_ROWID_EQ;
                            break;
                        case 0:
                            idxNum |= TERMS_VTAB_IDX_DICTIONARY_EQ;
                            break;
                        case 1:
                            idxNum |= TERMS_VTAB_IDX_EXPRESSION_EQ;
                            break;
                        case 2:
                            idxNum |= TERMS_VTAB_IDX_READING_EQ;
                            break;
                        case 14:
                            idxNum |= TERMS_VTAB_IDX_SEQUENCE_EQ;
                            break;
                        default:
                            continue;
                    }
                    usage.$argvIndex = argvIndex++;
                    usage.$omit = 1;
                }
                idxInfo.$idxNum = idxNum;
                idxInfo.$estimatedRows = idxNum === 0 ? Math.max(1, termRecordStore.size) : 32;
                idxInfo.$estimatedCost = idxNum === 0 ? Math.max(1, termRecordStore.size) : 32;
                return 0;
            },
            /**
             * @param {unknown} pVtab
             * @returns {number}
             */
            xDisconnect(pVtab) {
                vtab.xVtab.dispose(toPtr(pVtab));
                return 0;
            },
            /**
             * @param {unknown} pVtab
             * @returns {number}
             */
            xDestroy(pVtab) {
                vtab.xVtab.dispose(toPtr(pVtab));
                return 0;
            },
            /**
             * @param {unknown} _pVtab
             * @param {unknown} ppCursor
             * @returns {number}
             */
            xOpen(_pVtab, ppCursor) {
                const cursor = vtab.xCursor.create(toPtr(ppCursor));
                termsVtabCursorState.set(cursor.pointer, {ids: [], index: 0});
                return 0;
            },
            /**
             * @param {unknown} pCursor
             * @returns {number}
             */
            xClose(pCursor) {
                const cursorPtr = toPtr(pCursor);
                termsVtabCursorState.delete(cursorPtr);
                vtab.xCursor.dispose(cursorPtr);
                return 0;
            },
            /**
             * @param {unknown} pCursor
             * @param {unknown} idxNum
             * @param {unknown} _idxStr
             * @param {unknown} argc
             * @param {unknown} argv
             * @returns {number}
             */
            xFilter(pCursor, idxNum, _idxStr, argc, argv) {
                const cursorPtr = toPtr(pCursor);
                const state = termsVtabCursorState.get(cursorPtr);
                if (typeof state === 'undefined') { return 0; }
                const args = capi.sqlite3_values_to_js(toPtr(argc), toPtr(argv));
                let argIndex = 0;
                /** @type {number|null} */
                let rowId = null;
                /** @type {string|null} */
                let dictionary = null;
                /** @type {string|null} */
                let expression = null;
                /** @type {string|null} */
                let reading = null;
                /** @type {number|null} */
                let sequence = null;
                const idxBits = toPtr(idxNum);
                if ((idxBits & TERMS_VTAB_IDX_ROWID_EQ) !== 0) { rowId = asNumber(args[argIndex++], -1); }
                if ((idxBits & TERMS_VTAB_IDX_DICTIONARY_EQ) !== 0) {
                    dictionary = getTermRecordStorageName(asString(args[argIndex++]));
                }
                if ((idxBits & TERMS_VTAB_IDX_EXPRESSION_EQ) !== 0) { expression = asString(args[argIndex++]); }
                if ((idxBits & TERMS_VTAB_IDX_READING_EQ) !== 0) { reading = asString(args[argIndex++]); }
                if ((idxBits & TERMS_VTAB_IDX_SEQUENCE_EQ) !== 0) { sequence = asNumber(args[argIndex++], -1); }

                const baseIds = (typeof rowId === 'number' && rowId > 0) ? [rowId] : termRecordStore.getAllIds();
                /** @type {number[]} */
                const ids = [];
                for (const id of baseIds) {
                    if (id <= 0) { continue; }
                    const record = termRecordStore.getById(id);
                    if (typeof record === 'undefined') { continue; }
                    if (dictionary !== null && record.dictionary !== dictionary) { continue; }
                    if (expression !== null && record.expression !== expression) { continue; }
                    if (reading !== null && record.reading !== reading) { continue; }
                    if (sequence !== null && (record.sequence ?? -1) !== sequence) { continue; }
                    ids.push(id);
                }
                state.ids = ids;
                state.index = 0;
                return 0;
            },
            /**
             * @param {unknown} pCursor
             * @returns {number}
             */
            xNext(pCursor) {
                const state = termsVtabCursorState.get(toPtr(pCursor));
                if (typeof state !== 'undefined') {
                    ++state.index;
                }
                return 0;
            },
            /**
             * @param {unknown} pCursor
             * @returns {number}
             */
            xEof(pCursor) {
                const state = termsVtabCursorState.get(toPtr(pCursor));
                return (typeof state === 'undefined' || state.index >= state.ids.length) ? 1 : 0;
            },
            /**
             * @param {unknown} pCursor
             * @param {unknown} pContext
             * @param {unknown} column
             * @returns {number}
             */
            xColumn(pCursor, pContext, column) {
                const state = termsVtabCursorState.get(toPtr(pCursor));
                if (typeof state === 'undefined' || state.index >= state.ids.length) {
                    capi.sqlite3_result_null(toPtr(pContext));
                    return 0;
                }
                const id = state.ids[state.index];
                const record = termRecordStore.getById(id);
                if (typeof record === 'undefined') {
                    capi.sqlite3_result_null(toPtr(pContext));
                    return 0;
                }
                /** @type {unknown} */
                let value = null;
                switch (toPtr(column)) {
                    case 0: value = getDictionaryNameForTermRecordStorage(record.dictionary); break;
                    case 1: value = record.expression; break;
                    case 2: value = record.reading; break;
                    case 3: value = record.expressionReverse; break;
                    case 4: value = record.readingReverse; break;
                    case 5: value = null; break;
                    case 6: value = record.entryContentOffset; break;
                    case 7: value = record.entryContentLength; break;
                    case 8: value = record.entryContentDictName; break;
                    case 9: value = ''; break;
                    case 10: value = ''; break;
                    case 11: value = ''; break;
                    case 12: value = record.score; break;
                    case 13: value = '[]'; break;
                    case 14: value = record.sequence; break;
                    default: value = null; break;
                }
                capi.sqlite3_result_js(toPtr(pContext), value);
                return 0;
            },
            /**
             * @param {unknown} pCursor
             * @param {unknown} ppRowId
             * @returns {number}
             */
            xRowid(pCursor, ppRowId) {
                const state = termsVtabCursorState.get(toPtr(pCursor));
                const id = (typeof state === 'undefined' || state.index >= state.ids.length) ? 0 : state.ids[state.index];
                vtab.xRowid(toPtr(ppRowId), id);
                return 0;
            },
            /**
             * @returns {number}
             */
            xUpdate() {
                return capi.SQLITE_READONLY;
            },
        },
    });
    const rc = capi.sqlite3_create_module(dbPointer, 'manabitan_terms', typedModule, 0);
    if (rc !== 0) {
        throw new Error(`Failed to register manabitan_terms module: rc=${rc}`);
    }
    return typedModule;
}
