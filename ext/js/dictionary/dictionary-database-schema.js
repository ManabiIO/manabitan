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

export const CURRENT_DICTIONARY_SCHEMA_VERSION = 10;

export const PACKED_MEDIA_DICTIONARY_SCHEMA_VERSION = 11;

export const ONLINE_CONTENT_DICTIONARY_SCHEMA_VERSION = 12;

export const REFERENCE_TABLE_DICTIONARY_SCHEMA_VERSION = 13;

export const COMPACT_LOOKUP_INDEX_DICTIONARY_SCHEMA_VERSION = 14;

export const MAX_SUPPORTED_DICTIONARY_SCHEMA_VERSION = COMPACT_LOOKUP_INDEX_DICTIONARY_SCHEMA_VERSION;

export const BASE_DICTIONARY_SCHEMA_SQL = `
            CREATE TABLE IF NOT EXISTS dictionaries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                version INTEGER NOT NULL,
                summaryJson TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS termEntryContent (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                contentHash TEXT NOT NULL,
                contentZstd BLOB,
                contentOffset INTEGER,
                contentLength INTEGER,
                contentDictName TEXT,
                rules TEXT NOT NULL,
                definitionTags TEXT NOT NULL,
                termTags TEXT NOT NULL,
                glossaryJson TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS termMeta (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dictionary TEXT NOT NULL,
                expression TEXT NOT NULL,
                mode TEXT NOT NULL,
                dataJson TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS kanji (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dictionary TEXT NOT NULL,
                character TEXT NOT NULL,
                onyomi TEXT,
                kunyomi TEXT,
                tags TEXT,
                meaningsJson TEXT NOT NULL,
                statsJson TEXT
            );

            CREATE TABLE IF NOT EXISTS kanjiMeta (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dictionary TEXT NOT NULL,
                character TEXT NOT NULL,
                mode TEXT NOT NULL,
                dataJson TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS tagMeta (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dictionary TEXT NOT NULL,
                name TEXT NOT NULL,
                category TEXT,
                ord INTEGER,
                notes TEXT,
                score INTEGER
            );

            CREATE TABLE IF NOT EXISTS media (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dictionary TEXT NOT NULL,
                path TEXT NOT NULL,
                mediaType TEXT NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                content BLOB NOT NULL,
                contentOffset INTEGER NOT NULL DEFAULT 0,
                contentLength INTEGER NOT NULL DEFAULT 0,
                contentCompressionMethod INTEGER NOT NULL DEFAULT 0,
                contentUncompressedLength INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS sharedGlossaryArtifacts (
                dictionary TEXT PRIMARY KEY,
                contentOffset INTEGER NOT NULL,
                contentLength INTEGER NOT NULL,
                contentDictName TEXT NOT NULL,
                uncompressedLength INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS dictionaryImportPublications (
                sessionId TEXT PRIMARY KEY,
                publishedAt INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS dictionaryStorageHealth (
                title TEXT PRIMARY KEY,
                generationId TEXT,
                reason TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS termGlossaryTokens (
                dictionary TEXT NOT NULL,
                token TEXT NOT NULL,
                termId INTEGER NOT NULL,
                PRIMARY KEY (dictionary, token, termId)
            ) WITHOUT ROWID;

            CREATE TABLE IF NOT EXISTS termGlossarySearchTerms (
                dictionary TEXT NOT NULL,
                termId INTEGER NOT NULL,
                score INTEGER NOT NULL,
                PRIMARY KEY (dictionary, termId)
            ) WITHOUT ROWID;

            CREATE TABLE IF NOT EXISTS dictionaryGlossarySearchIndex (
                dictionary TEXT PRIMARY KEY,
                version INTEGER NOT NULL,
                termCount INTEGER NOT NULL,
                completedAt INTEGER NOT NULL
            ) WITHOUT ROWID;
        `;

export const ONLINE_CONTENT_SCHEMA_SQL = `
            -- Additive online content-layout metadata. Existing stores remain
            -- readable as the implicit epoch-0 legacy root until a validated
            -- replacement root is published.
            CREATE TABLE IF NOT EXISTS termContentStorageState (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                activeEpoch INTEGER NOT NULL,
                logicalHighWater INTEGER NOT NULL,
                activeRootId TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS termContentStorageRoots (
                rootId TEXT PRIMARY KEY,
                epoch INTEGER NOT NULL UNIQUE,
                logicalHighWater INTEGER NOT NULL,
                state TEXT NOT NULL CHECK (state IN ('staged', 'active', 'retired')),
                manifestJson TEXT NOT NULL,
                createdAt INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS termContentStorageLayouts (
                layoutId TEXT PRIMARY KEY,
                version INTEGER NOT NULL,
                regionId TEXT NOT NULL,
                manifestJson TEXT NOT NULL,
                manifestSha256 TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS termContentStorageRootLayouts (
                rootId TEXT NOT NULL,
                regionId TEXT NOT NULL,
                layoutId TEXT NOT NULL,
                logicalStart INTEGER NOT NULL,
                logicalLength INTEGER NOT NULL,
                PRIMARY KEY (rootId, regionId),
                UNIQUE (rootId, layoutId),
                FOREIGN KEY (rootId) REFERENCES termContentStorageRoots(rootId),
                FOREIGN KEY (layoutId) REFERENCES termContentStorageLayouts(layoutId)
            ) WITHOUT ROWID;

            CREATE TABLE IF NOT EXISTS termContentStorageFiles (
                fileId TEXT PRIMARY KEY,
                path TEXT NOT NULL UNIQUE,
                byteLength INTEGER NOT NULL,
                sha256 TEXT,
                state TEXT NOT NULL CHECK (state IN ('intent', 'staged', 'active', 'retired', 'deleting')),
                ownerJobId TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS termContentStorageCodecs (
                codecId TEXT PRIMARY KEY,
                fileId TEXT NOT NULL,
                formatVersion INTEGER NOT NULL,
                dictionaryBytes INTEGER NOT NULL,
                dictionarySha256 TEXT NOT NULL,
                strategyJson TEXT NOT NULL,
                FOREIGN KEY (fileId) REFERENCES termContentStorageFiles(fileId)
            );

            CREATE TABLE IF NOT EXISTS termContentOptimizationJobs (
                jobId TEXT PRIMARY KEY,
                dictionaryTitle TEXT NOT NULL,
                dictionaryGeneration TEXT NOT NULL,
                strategyVersion TEXT NOT NULL,
                phase TEXT NOT NULL CHECK (phase IN ('discover', 'sample', 'train', 'recompress', 'reclaim', 'completed', 'no-gain', 'deferred', 'failed')),
                cursorJson TEXT NOT NULL,
                checkpointJson TEXT NOT NULL,
                checkpointVersion INTEGER NOT NULL DEFAULT 0,
                retryAfter INTEGER,
                updatedAt INTEGER NOT NULL,
                allocationPages INTEGER,
                UNIQUE (dictionaryGeneration, strategyVersion)
            );

            CREATE UNIQUE INDEX IF NOT EXISTS idx_term_content_single_active_job
                ON termContentOptimizationJobs ((1))
                WHERE phase IN ('discover', 'sample', 'train', 'recompress', 'reclaim');

            CREATE TABLE IF NOT EXISTS termContentOptimizationCheckpoints (
                jobId TEXT NOT NULL,
                sequence INTEGER NOT NULL,
                kind TEXT NOT NULL,
                fileId TEXT,
                byteOffset INTEGER NOT NULL,
                byteLength INTEGER NOT NULL,
                sha256 TEXT,
                metadataJson TEXT NOT NULL,
                PRIMARY KEY (jobId, sequence),
                FOREIGN KEY (jobId) REFERENCES termContentOptimizationJobs(jobId)
            ) WITHOUT ROWID;

        `;

/**
 * @param {boolean} enableSecondaryIndexes
 * @returns {string[]}
 */
export function createDictionaryIndexesSql(enableSecondaryIndexes) {
    if (!enableSecondaryIndexes) {
        return [];
    }
    return [
        'CREATE INDEX IF NOT EXISTS idx_dictionaries_title ON dictionaries(title)',
        'CREATE INDEX IF NOT EXISTS idx_dictionaries_version ON dictionaries(version)',
        'CREATE INDEX IF NOT EXISTS idx_term_entry_content_hash ON termEntryContent(contentHash)',
        'CREATE INDEX IF NOT EXISTS idx_term_meta_expression_dictionary ON termMeta(expression, dictionary)',
        'CREATE INDEX IF NOT EXISTS idx_kanji_character_dictionary ON kanji(character, dictionary)',
        'CREATE INDEX IF NOT EXISTS idx_kanji_meta_character_dictionary ON kanjiMeta(character, dictionary)',
        'CREATE INDEX IF NOT EXISTS idx_tag_meta_dictionary_name ON tagMeta(dictionary, name)',
        'CREATE INDEX IF NOT EXISTS idx_media_dictionary_path ON media(dictionary, path)',
    ];
}

/**
 * @returns {string[]}
 */
export function createDropDictionaryIndexesSql() {
    return [
        'DROP INDEX IF EXISTS idx_dictionaries_title',
        'DROP INDEX IF EXISTS idx_dictionaries_version',
        'DROP INDEX IF EXISTS idx_term_entry_content_hash',
        'DROP INDEX IF EXISTS idx_term_meta_expression_dictionary',
        'DROP INDEX IF EXISTS idx_kanji_character_dictionary',
        'DROP INDEX IF EXISTS idx_kanji_meta_character_dictionary',
        'DROP INDEX IF EXISTS idx_tag_meta_dictionary_name',
        'DROP INDEX IF EXISTS idx_media_dictionary_path',
        // Legacy index names from pre-optimization schema revisions.
        'DROP INDEX IF EXISTS idx_terms_expression',
        'DROP INDEX IF EXISTS idx_terms_reading',
        'DROP INDEX IF EXISTS idx_terms_sequence',
        'DROP INDEX IF EXISTS idx_terms_expression_reverse',
        'DROP INDEX IF EXISTS idx_terms_reading_reverse',
        'DROP INDEX IF EXISTS idx_term_meta_dictionary',
        'DROP INDEX IF EXISTS idx_term_meta_expression',
        'DROP INDEX IF EXISTS idx_kanji_dictionary',
        'DROP INDEX IF EXISTS idx_kanji_character',
        'DROP INDEX IF EXISTS idx_kanji_meta_dictionary',
        'DROP INDEX IF EXISTS idx_kanji_meta_character',
        'DROP INDEX IF EXISTS idx_tag_meta_dictionary',
        'DROP INDEX IF EXISTS idx_tag_meta_name',
        'DROP INDEX IF EXISTS idx_media_dictionary',
        'DROP INDEX IF EXISTS idx_media_path',
    ];
}
