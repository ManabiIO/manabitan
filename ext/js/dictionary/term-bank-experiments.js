/*
 * Copyright (C) 2026  Yomitan Authors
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

/* eslint @stylistic/semi: ["error", "never"] */

/**
 * Per-import implementation switches. Qualified native lookup construction,
 * generic shared-span compression, bounded validated glossary reuse, and the
 * middle-CPU parser policy default on. Snapshot before asynchronous work and
 * copy effective values into each worker request.
 * Explicit false opts out for diagnostics; no toggle survives an import.
 * Exact compact glossary lists also default on; false retains MBR6 content.
 * @param {import('dictionary-importer').ImportExperiments} [options]
 * @returns {Readonly<Required<import('dictionary-importer').ImportExperiments>>}
 */
export function snapshotTermBankExperiments(options = {}) {
    return Object.freeze({
        experimentalGenericSpanCompression: typeof options.experimentalGenericSpanCompression === 'undefined' || options.experimentalGenericSpanCompression === true,
        experimentalReferenceTableFields: options.experimentalReferenceTableFields === true,
        experimentalParserWorkers3: typeof options.experimentalParserWorkers3 === 'undefined' || options.experimentalParserWorkers3 === true,
        experimentalSkipFusedParse: options.experimentalSkipFusedParse === true,
        experimentalLookupScratchReuse: typeof options.experimentalLookupScratchReuse === 'undefined' || options.experimentalLookupScratchReuse === true,
        experimentalNativeSegmentedLookup: typeof options.experimentalNativeSegmentedLookup === 'undefined' || options.experimentalNativeSegmentedLookup === true,
        experimentalDirectLookupArena: options.experimentalDirectLookupArena === true,
        experimentalSinglePassLookupCompaction: options.experimentalSinglePassLookupCompaction === true,
        experimentalTermBankSpans: options.experimentalTermBankSpans === true,
        experimentalNativeEscapedKeys: options.experimentalNativeEscapedKeys === true,
        experimentalValidatedGlossaryReuse: typeof options.experimentalValidatedGlossaryReuse === 'undefined' || options.experimentalValidatedGlossaryReuse === true,
        experimentalFusedSingleBank: options.experimentalFusedSingleBank === true,
        experimentalGlobalExactContentReuse: options.experimentalGlobalExactContentReuse === true,
        experimentalFastGlossaryNormalization: options.experimentalFastGlossaryNormalization === true,
        experimentalCompactGlossaryLists: typeof options.experimentalCompactGlossaryLists === 'undefined' || options.experimentalCompactGlossaryLists === true,
    })
}

/**
 * Must match EXPERIMENT_* in wasm/term-bank-parser.c. Single-bank admission and
 * lookup construction are selected in JavaScript and consume no native bit.
 * @param {import('dictionary-importer').ImportExperiments} options
 * @returns {number}
 */
export function getTermBankExperimentMask(options) {
    return (options.experimentalTermBankSpans === true ? 1 : 0) |
    (options.experimentalNativeEscapedKeys === true ? 2 : 0) |
    (options.experimentalValidatedGlossaryReuse === true ? 4 : 0) |
    (options.experimentalGlobalExactContentReuse === true ? 8 : 0) |
    (options.experimentalFastGlossaryNormalization === true ? 16 : 0) |
    (options.experimentalCompactGlossaryLists === true ? 32 : 0)
}
