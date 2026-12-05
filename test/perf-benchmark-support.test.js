/*
 * Copyright (C) 2026  Manabitan authors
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

import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {afterEach, describe, expect, test, vi} from 'vitest';
import {createBenchmarkEnvironment, extractImportResult, median, metricDelta, optionalMetric, parsePositiveInteger, percentDelta, roundMetric, summarizeImportFailureDiagnostics} from '../dev/perf/benchmark-support.js';
import {ensureFixtureFile, ensureSelectedPinnedDictionaryCache, loadDictionaryFixtures, selectDictionaryFixtures} from '../dev/perf/dictionary-fixtures.js';

const fixtures = await loadDictionaryFixtures();
const fixture = fixtures.jmdict;
const execFileAsync = promisify(execFile);
const probeTerms = Array.from({length: 12}, (_, index) => `term-${index}`);

/**
 * @returns {Record<string, any>}
 */
function validReport() {
    return {
        status: 'success',
        skippedVerification: false,
        benchmark: {
            dictionary: 'jmdict',
            pinnedDictionaries: true,
            productionImportDefaults: true,
            traceEnabled: false,
            authoritativeTiming: true,
            phaseProfiling: false,
            phaseScreenshots: false,
            processSampling: false,
            importFlags: null,
            validation: {
                title: fixture.expectedTitle,
                revision: fixture.revision,
                termRows: fixture.termRows,
                contentReadable: true,
                probeCount: 12,
                probeTerms: [...probeTerms],
                restart: {title: fixture.expectedTitle, revision: fixture.revision, termRows: fixture.termRows, contentReadable: true, probeCount: 12, mediaFiles: 0},
                media: {mode: 'all', totalFiles: 0, totalBytes: 0, files: 0, bytes: 0, sha256: createHash('sha256').digest('hex')},
                storage: {bytes: 1000000},
                lookup: {observations: Array.from({length: 6}).flatMap((_, pass) => probeTerms.map((term) => ({pass, term, elapsedMs: 1, results: 1, originalTextLength: term.length, hasExactHeadwordMatch: true, sha256: 'b'.repeat(64)})))},
            },
        },
        phases: [{
            name: 'JMdict: total import',
            durationMs: 123.5,
            startMs: 100,
            endMs: 223.5,
            data: {kind: 'dictionary-import', dictionary: 'JMdict', browserTiming: {startedAtMs: 10, completedAtMs: 133.5, sequence: 1, sequenceBefore: 0, trigger: 'file-input-change', errorCount: 0}, importDebug: {hasResult: true, resultTitle: fixture.expectedTitle, errorCount: 0, addSettingsErrorCount: 0, usesFallbackStorage: false}},
        }, {
            name: 'Import JMdict via file input',
            startMs: 100,
            endMs: 140,
        }],
    };
}

describe('import failure diagnostics', () => {
    test('preserves the strongest evidence exposed by the current count-only completion payload', () => {
        const diagnostics = summarizeImportFailureDiagnostics({
            dictionary: 'VNDB Characters by Bee',
            completion: {
                importRunGeneration: 1,
                importRunCurrent: true,
                errorCount: 1,
                importedTitles: [],
                sequence: 1,
                completedAtEpochMs: 1795896666173,
                completedAtMonotonicMs: 24758.3,
            },
            progressLabel: '',
            lastImportDebug: null,
            stepTimingHistory: [{dictionaryIndex: 1, stepDisplay: 'Step 3 of 5', label: 'Loading dictionary', elapsedMs: 96.6}],
        });
        expect(diagnostics.detailAvailability).toBe('completion-and-progress-only');
        expect(diagnostics).toMatchObject({completion: {errorCount: 1, importedTitles: []}});
        expect(diagnostics.firstUnderlyingError).toBeNull();
        expect(diagnostics.recentImportSteps).toContainEqual(expect.objectContaining({stepDisplay: 'Step 3 of 5', label: 'Loading dictionary'}));
        expect(diagnostics.note).toContain('no underlying Error list');
    });

    test('keeps the first serialized underlying error and bounded cause chain', () => {
        const diagnostics = summarizeImportFailureDiagnostics({
            completion: {errorCount: 1, errors: [{name: 'ArchiveError', message: 'bad central directory', cause: {name: 'RangeError', message: 'truncated record'}}]},
        });
        expect(diagnostics.detailAvailability).toBe('serialized-underlying-error');
        expect(diagnostics.firstUnderlyingError).toEqual({
            source: 'completion.errors[0]',
            error: {name: 'ArchiveError', message: 'bad central directory', cause: {name: 'RangeError', message: 'truncated record'}},
        });
    });

    test('bounds visible text and diagnostic history', () => {
        const diagnostics = summarizeImportFailureDiagnostics({
            errorText: 'E'.repeat(4096),
            stepTimingHistory: Array.from({length: 20}, (_, index) => ({dictionaryIndex: 1, stepDisplay: `Step ${String(index)} of 5`, label: 'Importing data'})),
            consoleErrors: Array.from({length: 20}, (_, index) => `console ${String(index)}`),
        });
        expect(String(diagnostics.visibleErrorText).length).toBeLessThan(2100);
        expect(diagnostics.recentImportSteps).toHaveLength(6);
        expect(diagnostics.browserConsoleErrors).toHaveLength(6);
    });
});

describe('benchmark timing boundary', () => {
    test('includes time spent dispatching the file input', () => {
        expect(extractImportResult(validReport(), 'jmdict', fixture, false, null).totalImportMs).toBe(123.5);
    });
    test('rejects the old post-dispatch timing boundary', () => {
        const report = validReport();
        report.phases[0].startMs = 140;
        report.phases[0].durationMs = 83.5;
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('include file-input dispatch');
    });
    test('rejects absent or duplicated trigger measurements', () => {
        const report = validReport();
        report.phases.pop();
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('include file-input dispatch');
        const duplicate = validReport();
        duplicate.phases.push(duplicate.phases[1]);
        expect(() => extractImportResult(duplicate, 'jmdict', fixture, false, null)).toThrow('include file-input dispatch');
    });
    test('uses browser timing independently of automation overhead', () => {
        const report = validReport();
        report.phases[0].endMs = 1000;
        report.phases[0].durationMs = 900;
        const result = extractImportResult(report, 'jmdict', fixture, false, null);
        expect(result.totalImportMs).toBe(123.5);
        expect(result.automationObservedImportMs).toBe(900);
    });
    test.each([null, {startedAtMs: 1, completedAtMs: 2, sequence: 0, sequenceBefore: 0, trigger: 'file-input-change', errorCount: 0}])('rejects absent or stale browser timing', (timing) => {
        const report = validReport();
        report.phases[0].data.browserTiming = timing;
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('browser monotonic');
    });
});

describe('benchmark count arguments', () => {
    test.each(['', '0', '-1', '1.5', '5junk', 'NaN', 'Infinity', '1e3', ' 5', '5 ', '9007199254740992'])('rejects %j', (value) => {
        expect(() => parsePositiveInteger(value, '--runs')).toThrow('positive safe integer');
    });
    test('accepts positive safe integers without truncation', () => {
        expect(parsePositiveInteger('5', '--runs')).toBe(5);
        expect(parsePositiveInteger('9007199254740991', '--runs')).toBe(Number.MAX_SAFE_INTEGER);
    });
    test.each(['--runs', '--pairs'])('CLI rejects malformed %s before launching a browser', async (flag) => {
        const script = flag === '--runs' ? 'dev/perf/import-benchmark.js' : 'dev/perf/import-ab.js';
        await expect(execFileAsync(process.execPath, [script, 'jmdict', flag, '1.5'])).rejects.toThrow('positive safe integer');
    });
    test('A/B rejects a malformed explicit environment count', async () => {
        await expect(execFileAsync(process.execPath, ['dev/perf/import-ab.js', 'jmdict', '--flags', '{}'], {
            env: {...process.env, MANABITAN_AB_PAIR_ITERATIONS: '5junk'},
        })).rejects.toThrow('positive safe integer');
    });
});

describe('benchmark environment isolation', () => {
    test('removes inherited flags, traces, browser selection, early exits and skipped checks', () => {
        const parent = {
            PATH: '/bin',
            PLAYWRIGHT_BROWSERS_PATH: '/cache',
            MANABITAN_E2E_IMPORT_FLAGS_JSON: '{"zipMaxWorkers":99}',
            MANABITAN_E2E_IMPORT_TRACE_PATH: '/unrequested-trace',
            MANABITAN_E2E_STOP_AFTER_INITIAL_IMPORTS: '1',
            MANABITAN_E2E_CONTENT_PROBE_LIMIT: '1',
            MANABITAN_E2E_STRICT_RUNTIME: '0',
            MANABITAN_CHROMIUM_BROWSER: 'edge',
            MANABITAN_CHROMIUM_HEADLESS: '0',
        };
        const original = {...parent};
        const env = createBenchmarkEnvironment(parent, {});
        expect(parent).toEqual(original);
        expect(env).toEqual({
            PATH: '/bin',
            PLAYWRIGHT_BROWSERS_PATH: '/cache',
            MANABITAN_E2E_STRICT_RUNTIME: '1',
            MANABITAN_CHROMIUM_BROWSER: 'chromium',
            MANABITAN_CHROMIUM_HEADLESS: '1',
            MANABITAN_CHROMIUM_ALLOW_HEADED_FALLBACK: '0',
        });
    });
    test('restores only explicitly requested overrides', () => {
        const env = createBenchmarkEnvironment({MANABITAN_E2E_IMPORT_FLAGS_JSON: 'inherited'}, {
            MANABITAN_E2E_IMPORT_FLAGS_JSON: '{"zipMaxWorkers":3}',
            MANABITAN_E2E_IMPORT_TRACE_PATH: '/explicit-trace',
        });
        expect(env.MANABITAN_E2E_IMPORT_FLAGS_JSON).toBe('{"zipMaxWorkers":3}');
        expect(env.MANABITAN_E2E_IMPORT_TRACE_PATH).toBe('/explicit-trace');
    });
});

describe('benchmark report acceptance', () => {
    test('accepts the exact validated fixture and retains missing diagnostics as null', () => {
        expect(extractImportResult(validReport(), 'jmdict', fixture, false, null)).toMatchObject({totalImportMs: 123.5, step4Breakdown: null});
    });
    test.each([null, [], {}, {status: 'failed'}])('rejects malformed or failed reports: %j', (report) => {
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow();
    });
    test.each([
        ['dictionary', 'jitendex'],
        ['pinnedDictionaries', false],
        ['productionImportDefaults', false],
        ['traceEnabled', true],
        ['authoritativeTiming', false],
        ['phaseProfiling', true],
        ['phaseScreenshots', true],
        ['processSampling', true],
        ['importFlags', {}],
    ])('rejects configuration mismatch: %s', (key, value) => {
        const report = validReport();
        report.benchmark[key] = value;
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('configuration');
    });
    test.each([0, -1, Number.NaN, Infinity, '123', null])('rejects invalid duration: %j', (durationMs) => {
        const report = validReport();
        report.phases[0].durationMs = durationMs;
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('total-import');
    });
    test('rejects skipped verification', () => {
        const report = validReport();
        report.skippedVerification = true;
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('verification');
    });
    test('rejects duplicate matching phases', () => {
        const report = validReport();
        report.phases.push(structuredClone(report.phases[0]));
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('total-import');
    });
    test('rejects a successful report for the wrong dictionary', () => {
        const report = validReport();
        report.phases[0].name = 'Jitendex: total import';
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('total-import');
    });
    test.each([['hasResult', false], ['resultTitle', 'JMdict stale'], ['errorCount', 1], ['addSettingsErrorCount', 1], ['usesFallbackStorage', true]])('rejects invalid completion: %s', (key, value) => {
        const report = validReport();
        report.phases[0].data.importDebug[key] = value;
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('error-free');
    });
    test.each([['title', 'wrong'], ['revision', 'wrong'], ['termRows', 1], ['contentReadable', false], ['probeCount', 1]])('rejects invalid persisted fixture: %s', (key, value) => {
        const report = validReport();
        report.benchmark.validation[key] = value;
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('post-import');
    });
    test.each([undefined, null, [], probeTerms.slice(1), [...probeTerms, 'extra'], [...probeTerms.slice(1), probeTerms[1]], ['', ...probeTerms.slice(1)], [0, ...probeTerms.slice(1)]])('rejects an incomplete or ambiguous probe list: %j', (terms) => {
        const report = validReport();
        report.benchmark.validation.probeTerms = terms;
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('post-import');
    });
    test.each(['title', 'revision', 'termRows', 'contentReadable', 'probeCount'])('requires restart %s evidence', (field) => {
        const report = validReport();
        delete report.benchmark.validation.restart[field];
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('restart validation');
    });
    test.each([['title', 'wrong'], ['revision', 'wrong'], ['termRows', fixture.termRows - 1], ['contentReadable', false], ['probeCount', 11]])('rejects inconsistent restart %s evidence', (field, value) => {
        const report = validReport();
        report.benchmark.validation.restart[field] = value;
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('restart validation');
    });
    test('requires a complete browser restart receipt', () => {
        const report = validReport();
        delete report.benchmark.validation.restart;
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('restart validation');
    });
    test.each([
        ['pass', undefined],
        ['pass', -1],
        ['pass', 6],
        ['pass', 0.5],
        ['pass', '0'],
        ['term', undefined],
        ['term', 'other'],
        ['term', 0],
        ['originalTextLength', undefined],
        ['originalTextLength', 1],
        ['originalTextLength', 100],
        ['hasExactHeadwordMatch', undefined],
        ['hasExactHeadwordMatch', false],
        ['elapsedMs', -1],
        ['elapsedMs', Number.NaN],
        ['results', 0],
        ['results', 0.5],
        ['sha256', 'bad'],
    ])('rejects invalid lookup %s=%j', (field, value) => {
        const report = validReport();
        report.benchmark.validation.lookup.observations[0][field] = value;
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('storage/lookup');
    });
    test('rejects repeated lookup tuples even when all 72 observations are present', () => {
        const report = validReport();
        const observations = report.benchmark.validation.lookup.observations;
        observations[71] = {...observations[0]};
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('storage/lookup');
    });
    test('rejects missing or extra lookup observations', () => {
        for (const count of [71, 73]) {
            const report = validReport();
            const observations = report.benchmark.validation.lookup.observations;
            observations.push({...observations[0]});
            observations.length = count;
            expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('storage/lookup');
        }
    });
    test('accepts a complete lookup matrix in any receipt order', () => {
        const report = validReport();
        report.benchmark.validation.lookup.observations.reverse();
        expect(extractImportResult(report, 'jmdict', fixture, false, null).totalImportMs).toBe(123.5);
    });
    test('accepts trace reports only when explicitly requested and non-authoritative', () => {
        const report = validReport();
        report.benchmark.traceEnabled = true;
        report.benchmark.authoritativeTiming = false;
        expect(extractImportResult(report, 'jmdict', fixture, true, null).totalImportMs).toBe(123.5);
    });
    test.each(['media', 'storage', 'lookup'])('rejects JMdict reports missing %s verification', (field) => {
        const report = validReport();
        delete report.benchmark.validation[field];
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow();
    });
    test('requires the empty-stream media digest for a dictionary with no images', () => {
        const report = validReport();
        report.benchmark.validation.media.sha256 = 'a'.repeat(64);
        expect(() => extractImportResult(report, 'jmdict', fixture, false, null)).toThrow('media validation');
    });
});

describe('media dictionary benchmark acceptance', () => {
    /**
     * @param {'all'|'sample'} mode
     * @returns {Record<string, any>}
     */
    function mediaReport(mode) {
        const mediaFixture = fixtures.vndb;
        const report = validReport();
        report.benchmark.dictionary = 'vndb';
        report.benchmark.mediaCheck = mode;
        report.benchmark.validation = {
            title: mediaFixture.expectedTitle,
            revision: mediaFixture.revision,
            termRows: mediaFixture.termRows,
            contentReadable: true,
            probeCount: 12,
            probeTerms: [...probeTerms],
            restart: {title: mediaFixture.expectedTitle, revision: mediaFixture.revision, termRows: mediaFixture.termRows, contentReadable: true, probeCount: 12, mediaFiles: mediaFixture.mediaFiles},
            media: {mode, totalFiles: mediaFixture.mediaFiles, totalBytes: mediaFixture.mediaBytes, files: mode === 'all' ? mediaFixture.mediaFiles : 64, bytes: mode === 'all' ? mediaFixture.mediaBytes : 1024, sha256: 'a'.repeat(64)},
            storage: {bytes: 300000000},
            lookup: report.benchmark.validation.lookup,
        };
        report.phases[0].name = 'VNDB: total import';
        report.phases[0].data.dictionary = 'VNDB';
        report.phases[0].data.importDebug.resultTitle = mediaFixture.expectedTitle;
        report.phases[1].name = 'Import VNDB via file input';
        return report;
    }
    test.each(['all', 'sample'])('accepts explicitly requested %s media verification', (mode) => {
        const selected = /** @type {'all'|'sample'} */ (mode);
        expect(extractImportResult(mediaReport(selected), 'vndb', fixtures.vndb, false, null, selected).totalImportMs).toBe(123.5);
    });
    test('rejects a terms-only result for a media dictionary', () => {
        const report = mediaReport('all');
        delete report.benchmark.validation.media;
        expect(() => extractImportResult(report, 'vndb', fixtures.vndb, false, null)).toThrow('media validation');
    });
    test('rejects sampled verification when exhaustive verification was requested', () => {
        expect(() => extractImportResult(mediaReport('sample'), 'vndb', fixtures.vndb, false, null)).toThrow('configuration');
        const report = mediaReport('all');
        report.benchmark.validation.media.files = 64;
        expect(() => extractImportResult(report, 'vndb', fixtures.vndb, false, null)).toThrow('media validation');
    });
    test.each(['storage', 'lookup'])('rejects missing %s observations', (field) => {
        const report = mediaReport('all');
        delete report.benchmark.validation[field];
        expect(() => extractImportResult(report, 'vndb', fixtures.vndb, false, null)).toThrow('storage/lookup');
    });
    test.each(['', 'skip', '--runs'])('rejects invalid media mode %j before launching a browser', async (mode) => {
        await expect(execFileAsync(process.execPath, ['dev/perf/import-benchmark.js', 'vndb', '--media-check', mode])).rejects.toThrow('--media-check must be all or sample');
    });
});

describe('missing diagnostic metrics', () => {
    test.each([null, undefined, '0', Number.NaN, Infinity, -1])('does not coerce %j to zero', (value) => {
        expect(optionalMetric(value)).toBeNull();
    });
    test('preserves genuine zero and fractional measurements', () => {
        expect(optionalMetric(0)).toBe(0);
        expect(optionalMetric(1.5)).toBe(1.5);
    });
    test('propagates unavailability through summaries and deltas', () => {
        expect(metricDelta(null, 2)).toBeNull();
        expect(percentDelta(0, 2)).toBeNull();
        expect(median([1, null, 3])).toBeNull();
        expect(median([])).toBeNull();
        expect(roundMetric(null)).toBeNull();
        expect(median([4, 1, 3, 2])).toBe(2.5);
        expect(metricDelta(2, 1)).toBe(-1);
        expect(percentDelta(2, 1)).toBe(-50);
    });
});


describe('benchmark package selection', () => {
    test.each(['', 'firefox-dev', '--trace'])('rejects unsupported build target %j before starting a browser', async (target) => {
        await expect(execFileAsync(process.execPath, ['dev/perf/import-benchmark.js', 'jmdict', '--build-target', target]))
            .rejects.toMatchObject({stderr: expect.stringContaining('--build-target must be chrome or chrome-dev')});
    });
});

describe('atomic pinned fixture installation', () => {
    /** @type {string[]} */
    const temporaryDirectories = [];
    afterEach(async () => {
        vi.restoreAllMocks();
        await Promise.all(temporaryDirectories.splice(0).map(async (dir) => await rm(dir, {recursive: true, force: true})));
    });

    /**
     * @returns {Promise<{filePath: string, dir: string, bytes: Buffer, sampleFixture: import('../dev/perf/dictionary-fixtures.js').DictionaryFixture}>}
     */
    async function setup() {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'manabitan-fixture-test-'));
        temporaryDirectories.push(dir);
        const bytes = Buffer.from('test archive');
        const sampleFixture = {...fixture, sizeBytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex')};
        return {dir, filePath: path.join(dir, 'fixture.zip'), bytes, sampleFixture};
    }

    test('keeps VNDB optional in the existing fixture selector', () => {
        expect(Object.keys(selectDictionaryFixtures(fixtures))).toEqual(['jmdict', 'jmnedict', 'jitendex']);
        expect(Object.keys(selectDictionaryFixtures(fixtures, ['vndb']))).toEqual(['jmdict', 'jmnedict', 'jitendex', 'vndb']);
    });

    test('prepares only explicitly requested fixtures', async () => {
        const {dir} = await setup();
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('missing', {status: 404}));
        await expect(ensureSelectedPinnedDictionaryCache(dir, ['vndb'])).rejects.toThrow('404');
        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(fetchSpy.mock.calls[0][0]).toBe(fixtures.vndb.url);
    });
    test('rejects unknown fixtures before downloading anything', async () => {
        const {dir} = await setup();
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        await expect(ensureSelectedPinnedDictionaryCache(dir, ['jmdict', 'missing'])).rejects.toThrow('Unknown performance dictionary');
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    test('does not fetch an already verified cache file', async () => {
        const {filePath, bytes, sampleFixture} = await setup();
        await writeFile(filePath, bytes);
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        await ensureFixtureFile(sampleFixture, filePath);
        expect(fetchSpy).not.toHaveBeenCalled();
    });
    test('preserves the existing path when downloaded bytes fail integrity', async () => {
        const {filePath, dir, sampleFixture} = await setup();
        await writeFile(filePath, 'old bytes');
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('wrong bytes'));
        await expect(ensureFixtureFile(sampleFixture, filePath)).rejects.toThrow('integrity mismatch');
        expect(await readFile(filePath, 'utf8')).toBe('old bytes');
        expect(await readdir(dir)).toEqual(['fixture.zip']);
    });
    test('rejects HTTP errors without removing the old cache file', async () => {
        const {filePath, sampleFixture} = await setup();
        await writeFile(filePath, 'old bytes');
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('missing', {status: 404}));
        await expect(ensureFixtureFile(sampleFixture, filePath)).rejects.toThrow('404');
        expect(await readFile(filePath, 'utf8')).toBe('old bytes');
    });
    test('atomically replaces corrupt cache bytes without leaving temporary files', async () => {
        const {filePath, dir, bytes, sampleFixture} = await setup();
        await writeFile(filePath, 'old bytes');
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(bytes));
        await ensureFixtureFile(sampleFixture, filePath);
        expect(await readFile(filePath)).toEqual(bytes);
        expect(await readdir(dir)).toEqual(['fixture.zip']);
    });
    test('concurrent preparation of the same fixture leaves one verified file', async () => {
        const {filePath, dir, bytes, sampleFixture} = await setup();
        vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(bytes));
        await Promise.all([ensureFixtureFile(sampleFixture, filePath), ensureFixtureFile(sampleFixture, filePath)]);
        expect(await readFile(filePath)).toEqual(bytes);
        expect(await readdir(dir)).toEqual(['fixture.zip']);
    });
});
